import { Button, Card, Field, Form, Input } from '@aptura/ui';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { createApi } from '../../trpc';

type Api = ReturnType<typeof createApi>;
export type MyTerms = Awaited<ReturnType<Api['profiles']['getMine']['query']>>;
export type TermOptions = Awaited<ReturnType<Api['profiles']['listTerms']['query']>>;
type FieldName = Exclude<keyof TermOptions, 'labels'>;
type Shown = Parameters<Api['profiles']['addTerm']['mutate']>[0]['shown'];
type Change = { tag: string } & ({ decision: 'add'; shown: Shown } | { decision: 'remove' });
type Message = { text: string; tone: 'status' | 'alert' };

const FIELDS = [
  { field: 'skills', title: 'Skills', word: 'skill' },
  { field: 'domains', title: 'Fields', word: 'field' },
] as const satisfies readonly { field: FieldName; title: string; word: string }[];

/** Cleans up what was typed the same way the server does. */
const clean = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');

function describeFailure(error: unknown): string {
  const { reason, message, uncertain } = describeProblem(error);
  switch (reason) {
    case 'stale_state':
      return 'Your profile changed since you opened it, so nothing was saved. Check the latest version, then try again.';
    case 'unknown_term':
      return 'Choose a skill or field from the list.';
    case 'too_many_terms':
      return 'That list is full. Remove something, then try again.';
    case 'profile_unavailable':
      return 'Your profile is unavailable right now. Please try again later.';
    default:
      return uncertain && reason === undefined
        ? "We couldn't tell if that was saved. Check the latest version before you try again."
        : message;
  }
}

export function TermPicker({
  mine,
  options,
  isOutOfDate,
  reload,
}: {
  mine: MyTerms;
  options: TermOptions;
  /** The last reload failed, so this might not be what's saved now. */
  isOutOfDate: boolean;
  /** Gets what's saved now. False means it couldn't. */
  reload: () => Promise<boolean>;
}) {
  const scope = usePrivateApi();
  const [message, setMessage] = useState<Message | null>(null);
  const [reloadFailed, setReloadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const isBlocked = isOutOfDate || reloadFailed;
  /** How a term is shown, such as "SQL". What's checked and sent is always the stored term. */
  const show = (term: string) => options.labels?.[term] ?? term;

  // The button that was used may be gone now, so don't leave keyboard users lost.
  const changed = useRef(false);
  useEffect(() => {
    if (changed.current && document.activeElement === document.body) heading.current?.focus();
    changed.current = false;
  }, [mine]);

  async function refresh() {
    const ok = await reload();
    setReloadFailed(!ok);
    return ok;
  }

  /** Saves one change. Every change uses the revision on show, so only one can run at a time. */
  async function save(field: FieldName, change: Change): Promise<boolean> {
    if (busy.current || isBlocked) return false;
    busy.current = true;
    setSaving(true);
    changed.current = true;
    setMessage(null);
    const input = { field, tag: change.tag, expectedRevision: mine.profile.revision };
    try {
      if (change.decision === 'add') {
        await scope.rpc.profiles.addTerm.mutate({ ...input, shown: change.shown });
      } else {
        await scope.rpc.profiles.removeTerm.mutate(input);
      }
      const shown = show(change.tag);
      const text = change.decision === 'add' ? `Added ${shown}.` : `Removed ${shown}.`;
      setMessage({ text, tone: 'status' });
      await refresh();
      return true;
    } catch (error) {
      setMessage({ text: describeFailure(error), tone: 'alert' });
      // It may have been saved, or something else may have changed.
      await refresh();
      return false;
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  return (
    <Card>
      <div role="status">
        {saving &&
          "Saving a change. You can keep typing, but you can't add or remove anything until it's finished."}
      </div>
      <section
        aria-labelledby="my-terms"
        aria-busy={saving || undefined}
        className="flex min-w-0 flex-col gap-stack"
      >
        <div className="flex flex-col gap-2">
          <h2
            id="my-terms"
            ref={heading}
            tabIndex={-1}
            className="font-heading text-[1.5rem] leading-tight tracking-[-0.01em] wrap-anywhere"
          >
            Your skills and fields
          </h2>
          <p>
            Add the professional skills and fields you want to be matched on. The Aptura team sees
            what you add, and it's used to rank experts for projects. Aptura doesn't check it.
          </p>
          <p>
            Only add what describes your professional work. Don't use this to share anything about
            your health, care, legal matters or private life.
          </p>
        </div>

        {/* Both are always on the page, so screen readers announce what's put in them. */}
        <div role="status">
          {message?.tone === 'status' && (
            <p className="rounded-md bg-info-tint p-3 text-info-ink">{message.text}</p>
          )}
        </div>
        <div role="alert" className="flex flex-col gap-3">
          {message?.tone === 'alert' && (
            <p className="rounded-md bg-warning-tint p-3 text-warning-ink">{message.text}</p>
          )}
          {isBlocked && (
            <div className="rounded-md bg-warning-tint p-3 text-warning-ink">
              <p>
                We couldn't load your latest profile, so you can't make changes right now. What you
                see here might be out of date.
              </p>
              <Button
                className="mt-2"
                aria-disabled={saving || undefined}
                onClick={() => {
                  if (!busy.current) return refresh();
                }}
              >
                Reload
              </Button>
            </div>
          )}
        </div>

        {FIELDS.map(({ field, title, word }) => (
          <TermSection
            key={field}
            title={title}
            word={word}
            current={mine.profile.values[field]}
            removed={mine.removed[field]}
            options={options[field]}
            show={show}
            isBlocked={isBlocked || saving}
            save={(change) => save(field, change)}
          />
        ))}
      </section>
    </Card>
  );
}

function TermSection({
  title,
  word,
  current,
  removed,
  options,
  show,
  isBlocked,
  save,
}: {
  title: string;
  word: string;
  current: MyTerms['profile']['values'][FieldName];
  removed: MyTerms['removed'][FieldName];
  options: readonly string[];
  show: (term: string) => string;
  isBlocked: boolean;
  save: (change: Change) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | undefined>();
  const id = useId();
  const entered = current.filter(({ source }) => source.origin === 'expert');
  const unknown = current.filter(({ source }) => source.origin !== 'expert');
  const isIn = (terms: readonly { value: string }[], tag: string) =>
    terms.some(({ value }) => value === tag);
  const disabled = isBlocked || undefined;

  async function add() {
    const sent = text;
    const tag = clean(sent);
    if (!options.includes(tag)) {
      setError(`Choose a ${word} from the list.`);
      return;
    }
    if (isIn(entered, tag)) {
      setError(`You've already added that ${word}.`);
      return;
    }
    const shown = isIn(unknown, tag) ? 'unknown' : isIn(removed, tag) ? 'removed' : 'none';
    if (await save({ tag, decision: 'add', shown })) {
      setText((currentText) => (currentText === sent ? '' : currentText));
    }
  }

  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3">
      <h3 id={id} className="font-semibold">
        {title}
      </h3>
      {entered.length === 0 ? (
        <p className="text-ink-muted">You haven't added any yet.</p>
      ) : (
        <ul className="flex list-none flex-col gap-2 p-0">
          {entered.map(({ value }) => (
            <Term key={value} value={show(value)} note="Added by you, not checked by Aptura">
              <Button
                size="sm"
                aria-label={`Remove ${show(value)}`}
                aria-disabled={disabled}
                onClick={() => save({ tag: value, decision: 'remove' })}
              >
                Remove
              </Button>
            </Term>
          ))}
        </ul>
      )}

      <Form className="gap-2" onSubmit={() => (isBlocked ? undefined : add())}>
        <Field
          label={`Add a ${word}`}
          hint="Start typing, then choose one from the list."
          error={error}
        >
          <Input
            list={`${id}-options`}
            autoComplete="off"
            maxLength={100}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setError(undefined);
            }}
          />
        </Field>
        <datalist id={`${id}-options`}>
          {options
            .filter((option) => !isIn(entered, option))
            // Choosing one puts its label in the box. `clean` turns it back into the stored term.
            .map((option) => (
              <option key={option} value={show(option)} />
            ))}
        </datalist>
        <div>
          <Button type="submit" aria-disabled={disabled}>
            Add {word}
          </Button>
        </div>
      </Form>

      {unknown.length > 0 && (
        <section aria-label={`${title} already on your profile`} className="flex flex-col gap-2">
          <h4 className="font-medium">Already on your profile</h4>
          <p className="text-sm text-ink-muted">
            We don't know where these came from, so they aren't shared in your profile or used for
            ranking. Only add the ones that are yours.
          </p>
          <ul className="flex list-none flex-col gap-2 p-0">
            {unknown.map(({ value }) => (
              <Term key={value} value={show(value)} note="Not added by you">
                {options.includes(value) ? (
                  <Button
                    size="sm"
                    aria-label={`Add ${show(value)} as mine`}
                    aria-disabled={disabled}
                    onClick={() => save({ tag: value, decision: 'add', shown: 'unknown' })}
                  >
                    Add as mine
                  </Button>
                ) : (
                  <span className="text-sm text-ink-muted">Not on our list</span>
                )}
              </Term>
            ))}
          </ul>
        </section>
      )}

      {removed.length > 0 && (
        <section aria-label={`${title} you removed`} className="flex flex-col gap-2">
          <h4 className="font-medium">Removed</h4>
          <p className="text-sm text-ink-muted">Only you can see these here.</p>
          <ul className="flex list-none flex-col gap-2 p-0">
            {removed.map(({ value }) => (
              <Term key={value} value={show(value)}>
                <Button
                  size="sm"
                  aria-label={`Add ${show(value)} again`}
                  aria-disabled={disabled}
                  onClick={() => save({ tag: value, decision: 'add', shown: 'removed' })}
                >
                  Add again
                </Button>
              </Term>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

function Term({ value, note, children }: { value: string; note?: string; children: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-2">
      <div className="min-w-0 flex-1 basis-40">
        <p className="font-medium wrap-anywhere">{value}</p>
        {note !== undefined && <p className="text-sm text-ink-muted">{note}</p>}
      </div>
      {children}
    </li>
  );
}
