import { Badge, Button, Card, Checkbox, Field, Form, Input, Textarea } from '@aptura/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { createApi } from '../../trpc';
import { accessStore } from '../pipeline/details-access';

type Api = ReturnType<typeof createApi>;
export type Review = Awaited<ReturnType<Api['profiles']['cvReview']['query']>>;
type Suggestion = Review['suggestions'][number];
type FieldName = Suggestion['field'];
type Decision = Parameters<Api['profiles']['decideCvSuggestion']['mutate']>[0];
type Edited = NonNullable<Decision['edited']>;

/** A request that takes longer than this counts as uncertain. It's never resent. */
const LIMIT_MS = 30_000;
const POLL_MS = 5_000;
/** Any of these could mean we've lost access, so everything private is cleared. */
const LOST: readonly (number | undefined)[] = [401, 403, 404, 410];
/** The same rule as the terms section on this page: a lost-access status, a gone link or a block. */
function isLost(error: unknown): boolean {
  const { status, unavailable, reason } = describeProblem(error);
  return LOST.includes(status) || unavailable || reason === 'account_blocked';
}

/* ---- What each field looks like ---- */

type Part = { key: string; label: string; optional?: true; kind?: 'number' | 'long' | 'check' };
const value = (label: string, kind?: Part['kind']): Part[] => [{ key: 'value', label, kind }];
const FIELDS: Record<FieldName, { title: string; parts: Part[] }> = {
  headline: { title: 'Headline', parts: value('Headline') },
  summary: { title: 'Summary', parts: value('Summary', 'long') },
  years_experience: { title: 'Years of experience', parts: value('Years', 'number') },
  skills: { title: 'Skills', parts: value('Skill') },
  domains: { title: 'Fields', parts: value('Field') },
  credentials: { title: 'Possible licences and certifications', parts: value('Name') },
  experience: {
    title: 'Work',
    parts: [
      { key: 'title', label: 'Job title' },
      { key: 'organisation', label: 'Organisation', optional: true },
      { key: 'start', label: 'Start (YYYY or YYYY-MM)', optional: true },
      { key: 'end', label: 'End (YYYY or YYYY-MM)', optional: true },
      { key: 'current', label: 'I work here now', kind: 'check' },
    ],
  },
  education: {
    title: 'Education',
    parts: [
      { key: 'qualification', label: 'Qualification' },
      { key: 'institution', label: 'Institution', optional: true },
    ],
  },
};
const isRanked = (field: FieldName) => field === 'skills' || field === 'domains';

type Row = Record<string, string | boolean>;

function toRow(field: FieldName, saved: unknown): Row {
  const read = (key: string): unknown =>
    typeof saved === 'object' && saved !== null ? Reflect.get(saved, key) : saved;
  return Object.fromEntries(
    FIELDS[field].parts.map(({ key, kind }) => {
      const part = read(key);
      if (kind === 'check') return [key, part === true];
      return [key, typeof part === 'string' || typeof part === 'number' ? String(part) : ''];
    }),
  );
}

const cleanTag = (text: string) => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');

/** The server checks all of this again. */
function toEdited(field: FieldName, rows: readonly Row[]): Edited {
  const texts = rows.map((row) => String(row.value ?? '').trim());
  const first = texts[0] ?? '';
  const text = (row: Row, key: string) => String(row[key] ?? '').trim();
  const orNull = (row: Row, key: string) => text(row, key) || null;
  switch (field) {
    case 'headline':
    case 'summary':
      return { field, value: first };
    case 'years_experience':
      // A blank must not become zero.
      return { field, value: first === '' ? Number.NaN : Number(first) };
    case 'skills':
    case 'domains':
    case 'credentials':
      return { field, value: texts.map(cleanTag) };
    case 'experience':
      return {
        field,
        value: rows.map((row) => ({
          title: text(row, 'title'),
          organisation: orNull(row, 'organisation'),
          start: orNull(row, 'start'),
          end: orNull(row, 'end'),
          current: row.current === true,
        })),
      };
    case 'education':
      return {
        field,
        value: rows.map((row) => ({
          qualification: text(row, 'qualification'),
          institution: orNull(row, 'institution'),
        })),
      };
  }
}

function describeItem(field: FieldName, saved: unknown): string {
  const row = toRow(field, saved);
  if (field !== 'experience') {
    return FIELDS[field].parts
      .map(({ key }) => row[key])
      .filter(Boolean)
      .join(', ');
  }
  const until = row.current === true ? 'now' : row.end;
  const dates = [row.start, until].filter(Boolean).join(' to ');
  return [row.title, row.organisation, dates].filter(Boolean).join(', ');
}

/* ---- What each state says ---- */

const UNREADABLE: Partial<Record<NonNullable<Review['reason']>, string>> = {
  type_mismatch: 'We can only read PDF or plain text files.',
  no_text: 'We found little or no text in it. It may be a scan.',
  encrypted: 'It has a password or other protection.',
  corrupt: 'The file may be damaged.',
  too_large: 'It’s too big, or has too much text.',
  too_many_pages: 'It has too many pages.',
};

function describeState({ state, reason }: Review): string {
  switch (state) {
    case 'off':
      return "CV reading isn't available yet, so adding a CV doesn't change anything here.";
    case 'no_cv':
      return 'Add a CV to get suggestions.';
    case 'not_read':
      return "This CV hasn't been read. It may have been added before CV reading was turned on.";
    case 'waiting':
      return 'Your CV is waiting to be read. You can leave this page.';
    case 'unreadable':
      return `This CV can't be read yet. ${(reason && UNREADABLE[reason]) ?? ''} It's still saved, and this doesn't affect your applications.`;
    case 'failed':
      return reason === 'daily_limit'
        ? "You've reached today's limit for reading CVs. Your CV is still saved."
        : "We couldn't finish reading this CV. It's still saved, and this doesn't affect your applications.";
    case 'out_of_date':
      return 'These suggestions are out of date because you’ve added a newer CV, so we’ve hidden them.';
    case 'no_suggestions':
      return 'No suggestions. We didn’t find anything we could match to exact words in your CV.';
    case 'ready':
      return '';
  }
}

const DECIDED = { added: 'Accepted', replaced: 'Accepted', kept: 'Rejected' } as const;

type View =
  | { kind: 'loading' | 'failed' | 'lost' }
  /** `isOld` means this may not be what's saved now, so nothing can be sent. */
  | { kind: 'shown'; review: Review; isOld: boolean };

/**
 * The expert's private suggestions. They're kept here, not in the query cache,
 * so it's clear when they're removed. Each read has a number, and only the
 * newest can change the page. Clearing the page also uses up a number, so a
 * reply that was already on its way can't put anything back.
 */
export function CvReview() {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [message, setMessage] = useState<string | null>(null);
  const [isSaving, setSaving] = useState(false);
  const newest = useRef(0);
  /** Goes up whenever access is lost or the account changes. */
  const period = useRef(0);
  const busy = useRef(false);

  const clear = useCallback(() => {
    newest.current += 1;
    period.current += 1;
    setMessage(null);
    setView({ kind: 'lost' });
    // The refusal may be about the whole account, so every private section on the page goes too.
    accessStore(cache).close();
  }, [cache]);

  const load = useCallback(async () => {
    newest.current += 1;
    const number = newest.current;
    const started = period.current;
    // Until this read works, we don't know that what's shown is what's saved.
    setView((now) => (now.kind === 'shown' ? { ...now, isOld: true } : { kind: 'loading' }));
    try {
      const review = await scope.rpc.profiles.cvReview.query(undefined, {
        signal: AbortSignal.timeout(LIMIT_MS),
      });
      // A reply we can't read is a failed load. It must never break the rest of the Profile page.
      if (typeof review !== 'object' || review === null || !('state' in review)) {
        throw new TypeError('The CV review reply is not valid');
      }
      if (number === newest.current) setView({ kind: 'shown', review, isOld: false });
    } catch (error) {
      // Even an older read can tell us that access is lost.
      if (started === period.current && isLost(error)) clear();
      else if (number === newest.current) {
        setView((now) => (now.kind === 'shown' ? { ...now, isOld: true } : { kind: 'failed' }));
      }
    }
  }, [scope, clear]);

  useEffect(() => {
    void load();
    return () => {
      // Leaving, or another account: nothing from before can be shown.
      newest.current += 1;
      period.current += 1;
      busy.current = false;
      setSaving(false);
      setMessage(null);
      setView({ kind: 'loading' });
    };
  }, [load]);

  const isWaiting = view.kind === 'shown' && view.review.state === 'waiting' && !view.isOld;
  useEffect(() => {
    if (!isWaiting) return;
    const timer = setTimeout(() => void load(), POLL_MS);
    return () => clearTimeout(timer);
  }, [isWaiting, load]);

  async function decide(suggestion: Suggestion, decision: Decision['decision'], edited?: Edited) {
    if (busy.current || view.kind !== 'shown' || view.isOld) return;
    busy.current = true;
    setSaving(true);
    setMessage(null);
    const started = period.current;
    let text: string;
    try {
      const result = await scope.rpc.profiles.decideCvSuggestion.mutate(
        {
          suggestionId: suggestion.id,
          expectedRevision: view.review.revision,
          decision,
          ...(edited === undefined ? {} : { edited }),
        },
        { signal: AbortSignal.timeout(LIMIT_MS) },
      );
      text = result.changed
        ? 'Saved.'
        : 'This was already decided, so nothing changed. Here’s what’s saved.';
    } catch (error) {
      const { status, reason, uncertain, message: problem } = describeProblem(error);
      if (started !== period.current) return;
      if (isLost(error)) {
        busy.current = false;
        setSaving(false);
        clear();
        return;
      }
      if (reason === 'stale_state') {
        text = 'Something changed, so nothing was saved. Check the latest version, then decide.';
      } else if (reason === 'unknown_term') {
        text = 'Nothing was saved. Only use skills and fields from the list on this page.';
      } else if (reason === 'too_many_terms') {
        text = 'Nothing was saved, because that list is full. Remove something first.';
      } else if (status === 400) {
        text = 'Nothing was saved. Check what you entered, then try again.';
      } else if (uncertain) {
        text = "We couldn't tell if that was saved, so we haven't sent it again.";
      } else text = problem;
    }
    // Access was lost, or the account changed, while this was being sent.
    if (started !== period.current) return;
    setMessage(text);
    busy.current = false;
    setSaving(false);
    // Always check what's saved. Never send the decision again.
    void load();
    if (isRanked(suggestion.field)) {
      void cache.invalidateQueries({ queryKey: ['talent', 'my-terms'] });
    }
  }

  if (view.kind === 'loading') {
    return (
      <Card>
        <p role="status">Loading your CV suggestions…</p>
      </Card>
    );
  }
  if (view.kind !== 'shown') {
    return (
      <Card>
        <p role="alert">
          {view.kind === 'lost'
            ? "We can't show your CV suggestions right now."
            : "We couldn't load your CV suggestions."}
        </p>
        <div>
          <Button onClick={() => void load()}>Try again</Button>
        </div>
      </Card>
    );
  }

  const { review, isOld } = view;
  const isBlocked = isOld || isSaving;
  const hasResults = review.state === 'ready' || review.state === 'no_suggestions';
  return (
    <Card>
      <section aria-labelledby="cv-review" className="flex min-w-0 flex-col gap-stack">
        <div className="flex flex-col gap-2">
          <h2
            id="cv-review"
            className="font-heading text-[1.5rem] leading-tight tracking-[-0.01em] wrap-anywhere"
          >
            {hasResults && review.isDemo ? 'Demo suggestions' : 'Suggestions from your CV'}
          </h2>
          {hasResults && review.isDemo && (
            <p className="rounded-md bg-warning-tint p-3 text-warning-ink">
              These demo suggestions only match words from our list. Your CV hasn't been analysed.
            </p>
          )}
          {hasResults && review.isPartial && (
            <p>Some pages had no text we could read, so some things may be missing.</p>
          )}
          {review.state === 'ready' ? (
            <>
              <p>
                Only you can see these. Nothing is added to your profile until you accept it. A
                quote only shows that the words are in your CV. It doesn't prove they're true, or
                that we understood them.
              </p>
              <p>Each decision is about the whole section. To keep only part of it, choose Edit.</p>
            </>
          ) : (
            <p>{describeState(review)}</p>
          )}
        </div>
        <div role="status">{isSaving ? 'Saving…' : message}</div>
        {isOld && review.state === 'ready' && (
          <div role="alert" className="rounded-md bg-warning-tint p-3 text-warning-ink">
            <p>This might not be what's saved now, so you can't decide anything yet.</p>
            <Button className="mt-2" onClick={() => void load()}>
              Check what’s saved
            </Button>
          </div>
        )}
        {review.state !== 'ready' && review.state !== 'off' && (
          <div>
            <Button onClick={() => void load()}>Check again</Button>
          </div>
        )}
        {review.state === 'ready' &&
          review.suggestions.map((suggestion) => (
            <SuggestionSection
              key={suggestion.id}
              suggestion={suggestion}
              isBlocked={isBlocked}
              decide={(decision, edited) => decide(suggestion, decision, edited)}
            />
          ))}
      </section>
    </Card>
  );
}

function SuggestionSection({
  suggestion,
  isBlocked,
  decide,
}: {
  suggestion: Suggestion;
  isBlocked: boolean;
  decide: (decision: Decision['decision'], edited?: Edited) => Promise<void>;
}) {
  const { field, items, status } = suggestion;
  const { title } = FIELDS[field];
  const id = useId();
  const [rows, setRows] = useState<Row[] | null>(null);
  const disabled = isBlocked || undefined;
  const isOpen = status === 'open';

  return (
    <section
      aria-labelledby={id}
      data-testid="cv-suggestion"
      className="flex min-w-0 flex-col gap-3 border-t border-line pt-5"
    >
      <div>
        <h3 id={id} className="font-semibold">
          {title}
        </h3>
        <p className="text-sm text-ink-muted">From your CV, not checked</p>
        {(field === 'credentials' || field === 'education') && (
          <p className="text-sm">Licences, certifications and degrees never count as proof here.</p>
        )}
      </div>
      <ul className="flex list-none flex-col gap-2 rounded-md bg-hover p-3">
        {items.map((item, index) => (
          <li key={index} className="min-w-0 border-l-2 border-line pl-3">
            <p className="font-medium wrap-anywhere">
              {/* Only how it looks. Accept and Edit always use the stored value. */}
              {item.label ?? describeItem(field, item.value)}
            </p>
            <blockquote className="text-sm wrap-anywhere text-ink-muted">
              Your CV says: “{item.quote}”
            </blockquote>
          </li>
        ))}
      </ul>
      {status !== 'open' && (
        <Badge tone={status === 'kept' ? 'neutral' : 'success'}>{DECIDED[status]}</Badge>
      )}
      {isOpen && (
        <p className="text-sm text-ink-muted">
          {isRanked(field)
            ? 'If you accept, these become your own. The Aptura team can see them, and they’re used to rank experts for projects. You can remove them below.'
            : 'If you accept, this is saved to your private profile. It isn’t used for ranking.'}
        </p>
      )}
      {isOpen && rows === null && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            aria-label={`Accept ${title}`}
            aria-disabled={disabled}
            onClick={() => (isBlocked ? undefined : decide('accept'))}
          >
            Accept
          </Button>
          <Button
            aria-label={`Edit ${title}`}
            aria-disabled={disabled}
            onClick={() =>
              isBlocked ? undefined : setRows(items.map((item) => toRow(field, item.value)))
            }
          >
            Edit
          </Button>
          <Button
            variant="ghost"
            aria-label={`Reject ${title}`}
            aria-disabled={disabled}
            onClick={() => (isBlocked ? undefined : decide('reject'))}
          >
            Reject
          </Button>
        </div>
      )}
      {isOpen && rows !== null && (
        <Form
          onSubmit={() => (isBlocked ? undefined : decide('edit', toEdited(field, rows)))}
          className="gap-3"
        >
          <p>
            What you save is your own statement. The quote from your CV isn't kept as support for
            it.
          </p>
          {rows.map((row, index) => (
            <EditRow
              key={index}
              field={field}
              row={row}
              position={index + 1}
              change={(next) => setRows(rows.map((old, at) => (at === index ? next : old)))}
              leaveOut={
                rows.length > 1 ? () => setRows(rows.filter((_, at) => at !== index)) : undefined
              }
            />
          ))}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" aria-disabled={disabled}>
              Save my version
            </Button>
            <Button onClick={() => setRows(null)}>Cancel</Button>
          </div>
        </Form>
      )}
    </section>
  );
}

function EditRow({
  field,
  row,
  position,
  change,
  leaveOut,
}: {
  field: FieldName;
  row: Row;
  position: number;
  change: (row: Row) => void;
  leaveOut: (() => void) | undefined;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="sr-only">Item {position}</legend>
      {FIELDS[field].parts.map(({ key, label, kind, optional }) => {
        if (kind === 'check') {
          return (
            <Checkbox
              key={key}
              label={label}
              checked={row[key] === true}
              onCheckedChange={(checked) => change({ ...row, [key]: checked })}
            />
          );
        }
        const text = String(row[key] ?? '');
        return (
          <Field key={key} label={label} required={!optional}>
            {kind === 'long' ? (
              <Textarea
                value={text}
                maxLength={600}
                onChange={(event) => change({ ...row, [key]: event.target.value })}
              />
            ) : (
              <Input
                value={text}
                maxLength={200}
                inputMode={kind === 'number' ? 'numeric' : undefined}
                autoComplete="off"
                onChange={(event) => change({ ...row, [key]: event.target.value })}
              />
            )}
          </Field>
        );
      })}
      {leaveOut !== undefined && (
        <div>
          <Button size="sm" onClick={leaveOut}>
            Leave out item {position}
          </Button>
        </div>
      )}
    </fieldset>
  );
}
