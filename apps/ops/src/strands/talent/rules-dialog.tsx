import { Button, Dialog, Field, Form, Input, Select } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import {
  cleanTag,
  fingerprint,
  MAX_RULES,
  newId,
  ruleCount,
  summarise,
  toDraft,
  toItems,
  type Draft,
  type Importance,
  type TaggedRule,
} from './rules-draft';
import { LoadProblem, refreshRanking, watchAccess } from './talent-support';
import type { Requirement, RulesView, TermOptions } from './talent-types';

const IMPORTANCE = [
  { value: 'required', label: 'Required' },
  { value: 'preferred', label: 'Preferred' },
];

/** Edit the rules for a project. Nothing changes until someone chooses Save rules. */
export function RulesDialog({
  projectId,
  open,
  onOpenChange,
  onSaved,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after the rules are saved, even if someone has left, so the ranking can start again. */
  onSaved: () => void;
}) {
  const dirty = useRef(false);
  const busy = useRef(false);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const title = useRef<HTMLSpanElement>(null);
  const reportDirty = useCallback((value: boolean) => {
    dirty.current = value;
  }, []);
  useLayoutEffect(() => {
    // The shared dialog owns its close button. Keep it focusable while closing is blocked.
    const close = title.current
      ?.closest('[role="dialog"]')
      ?.querySelector('button[aria-label="Close"]');
    if (saving) close?.setAttribute('aria-disabled', 'true');
    return () => close?.removeAttribute('aria-disabled');
  }, [open, saving]);
  // Escape, the close button and Cancel all ask first when there are edits.
  const change = (next: boolean) => {
    if (busy.current) return;
    if (!next && dirty.current) {
      setAsking(true);
      return;
    }
    setAsking(false);
    onOpenChange(next);
  };
  // Only this dialog asks. Closing or reloading the tab, or moving around the app, is never
  // stopped: a browser question can freeze the page, so private details could stay on show,
  // and stopping Back or Forward could send a sign-in redirect to the wrong address.
  // Nothing behind this dialog can be used, and it has no links.
  return (
    <Dialog
      open={open}
      onOpenChange={change}
      title={<span ref={title}>Edit rules</span>}
      description="These rules apply to everyone on this project, not just the people you can see here."
      className="max-w-2xl"
    >
      {open && (
        <RulesBody
          projectId={projectId}
          asking={asking && !saving}
          reportDirty={reportDirty}
          busy={busy}
          saving={saving}
          setSaving={(value) => {
            busy.current = value;
            setSaving(value);
            if (value) setAsking(false);
          }}
          onKeepEditing={() => {
            if (!busy.current) setAsking(false);
          }}
          onDiscard={() => {
            if (busy.current) return;
            dirty.current = false;
            setAsking(false);
            onOpenChange(false);
          }}
          onCancel={() => change(false)}
          onSaved={() => {
            dirty.current = false;
            setAsking(false);
            onSaved();
          }}
        />
      )}
    </Dialog>
  );
}

type Controls = {
  asking: boolean;
  reportDirty: (dirty: boolean) => void;
  onKeepEditing: () => void;
  onDiscard: () => void;
  onCancel: () => void;
  busy: RefObject<boolean>;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onSaved: () => void;
};

type TypedTerm = { text: string; error?: string | undefined };

function RulesBody({ projectId, ...controls }: { projectId: string } & Controls) {
  const scope = usePrivateApi();
  const rules = useQuery({
    ...scope.query(['talent', 'rules-editor', projectId], (rpc, signal) =>
      rpc.matching.getRules.query({ projectId }, { signal }),
    ),
    // Always start from what is saved now.
    gcTime: 0,
    staleTime: Infinity,
  });
  const options = useQuery({
    ...scope.query(['talent', 'rule-options'], (rpc, signal) =>
      rpc.matching.listTerms.query(undefined, { signal }),
    ),
    staleTime: Infinity,
  });
  // Hiding the page clears these queries. Keep what the editor started from while it's
  // open, so showing the page again can't reload the editor and lose the edits.
  const [start, setStart] = useState<{ saved: RulesView; options: TermOptions } | null>(null);
  if (start === null && rules.data && options.data) {
    setStart({ saved: rules.data, options: options.data });
  }
  if (start !== null) return <Editor projectId={projectId} {...start} {...controls} />;
  if (rules.isPending || options.isPending) return <p role="status">Loading the rules…</p>;
  return (
    <LoadProblem
      error={rules.error ?? options.error}
      subject="the rules"
      onRetry={() => Promise.all([rules.refetch(), options.refetch()])}
    />
  );
}

function Editor({
  projectId,
  saved,
  options,
  asking,
  reportDirty,
  onKeepEditing,
  onDiscard,
  onCancel,
  onSaved,
  busy,
  saving,
  setSaving,
}: { projectId: string; saved: RulesView; options: TermOptions } & Controls) {
  const scope = usePrivateApi();
  const [initial] = useState<Draft>(() => toDraft(saved.items));
  const [draft, setDraft] = useState<Draft>(initial);
  const [base, setBase] = useState({ revision: saved.revision, items: saved.items });
  const [problem, setProblem] = useState<string | null>(null);
  const [stale, setStale] = useState<RulesView | 'failed' | null>(null);
  const [skill, setSkill] = useState<TypedTerm>({ text: '' });
  const [field, setField] = useState<TypedTerm>({ text: '' });
  const skillInput = useRef<HTMLInputElement>(null);
  const fieldInput = useRef<HTMLInputElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const uncertainSaves = useRef<{ revision: number; fingerprint: string }[]>([]);
  const active = useRef(true);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const built = toItems(draft);
  const changed = built.ok && fingerprint(built.items) !== fingerprint(base.items);
  const canSave = built.ok && (changed || uncertainSaves.current.length > 0);
  const unadded = skill.text.trim() !== '' || field.text.trim() !== '';
  const edited = unadded || changed || JSON.stringify(draft) !== JSON.stringify(initial);
  useLayoutEffect(() => {
    reportDirty(edited);
    return () => reportDirty(false);
  }, [edited, reportDirty]);

  const edit = (next: Draft) => {
    if (busy.current) return;
    setDraft(next);
    setProblem(null);
  };

  async function checkLatest(
    items: readonly Requirement[] | null,
    retry: boolean,
  ): Promise<boolean> {
    try {
      const latest = await watchAccess(
        scope.queryClient,
        scope.rpc.matching.getRules.query({ projectId }),
      );
      // Never send another save after someone has left.
      if (retry && latest.revision === base.revision) return active.current;
      const latestFingerprint = fingerprint(latest.items);
      if (items !== null && !unadded && latestFingerprint === fingerprint(items)) {
        onSaved();
        return false;
      }
      setBase({ revision: latest.revision, items: latest.items });
      if (
        uncertainSaves.current.some(
          (sent) => sent.revision !== latest.revision && sent.fingerprint === latestFingerprint,
        )
      ) {
        setStale(null);
        setProblem('These match the rules you tried to save earlier.');
      } else {
        setStale(latest);
      }
    } catch {
      if (!retry) setStale('failed');
      setProblem("We couldn't check the latest rules. Your changes are still here.");
    }
    return false;
  }

  async function loadLatest() {
    if (busy.current) return;
    setSaving(true);
    setProblem(null);
    saveButton.current?.focus();
    try {
      await checkLatest(built.ok ? built.items : null, false);
    } finally {
      setSaving(false);
    }
  }

  function submit() {
    if (busy.current) return;
    for (const [typed, update, input, word] of [
      [skill, setSkill, skillInput, 'skill'],
      [field, setField, fieldInput, 'field'],
    ] as const) {
      if (typed.text.trim() === '') continue;
      update({ ...typed, error: `Add this ${word}, or clear the box.` });
      input.current?.focus();
      return;
    }
    if (!built.ok || !canSave || stale === 'failed') return;
    void save(built.items);
  }

  async function save(items: Requirement[]) {
    setSaving(true);
    setProblem(null);
    saveButton.current?.focus();
    try {
      if (uncertainSaves.current.length && !(await checkLatest(items, true))) return;
      await watchAccess(
        scope.queryClient,
        scope.rpc.matching.saveRules.mutate({
          projectId,
          expectedRevision: base.revision,
          items,
        }),
      );
      onSaved();
    } catch (error) {
      // This also runs if the page is hidden, which stops the request. It can be shown
      // again with the same edits, so the result must be kept.
      const { reason, message, uncertain } = describeProblem(error);
      const notSaved = uncertainSaves.current.length
        ? "This try wasn't saved, but an earlier one might have been."
        : 'Nothing was saved.';
      if (reason === 'stale_revision') {
        // Keep every edit. Only the revision we save against moves on.
        await checkLatest(items, false);
      } else if (reason === 'unsupported_rule') {
        setProblem(
          `This project now has a saved rule that can't be used. ${notSaved} You can't fix this here. Ask the Aptura team to correct the rule.`,
        );
      } else if (reason === 'unknown_term' || reason === 'invalid_input') {
        setProblem(`One of the rules can't be used. ${notSaved} Check them, then try again.`);
      } else if (uncertain) {
        // If they left and came back to this project, show what's saved now.
        if (!active.current) refreshRanking(scope.queryClient, projectId);
        uncertainSaves.current.push({ revision: base.revision, fingerprint: fingerprint(items) });
        setProblem(
          "We couldn't tell if your rules were saved. Your changes are still here. Try again, and we'll check first.",
        );
      } else {
        setProblem(`${message} ${notSaved} Your changes are still here.`);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div role="status">{saving && 'Saving or checking rules… Editing is paused.'}</div>
      {saved.source === 'project' && base.revision === 0 && (
        <p className="rounded-md bg-info-tint p-3 text-info-ink">
          No rules are saved yet, so these come from the project's own skills and fields.
          {saved.ignored > 0 && " Some aren't on our list, so they weren't used."}
        </p>
      )}
      <p className="text-ink-muted">
        Skills and fields only change the score. They never move anyone out of the ranking. The
        minimum hours available for ranking can.
      </p>

      <TagList
        title="Skills"
        word="skill"
        rules={draft.skills}
        options={options.skills}
        onChange={(skills) => edit({ ...draft, skills })}
        total={ruleCount(draft)}
        typed={skill}
        onType={setSkill}
        input={skillInput}
        saving={saving}
        busy={busy}
      />
      <TagList
        title="Fields"
        word="field"
        rules={draft.domains}
        options={options.domains}
        onChange={(domains) => edit({ ...draft, domains })}
        total={ruleCount(draft)}
        typed={field}
        onType={setField}
        input={fieldInput}
        saving={saving}
        busy={busy}
      />
      <Field
        label="Minimum hours available for ranking each week"
        optional
        hint="People with fewer hours available for ranking don't meet this rule. Other work might not be included. People whose hours aren't known need checking."
        error={built.ok ? undefined : built.errors.hours}
      >
        <Input
          inputMode="numeric"
          disabled={saving}
          value={draft.hours}
          onChange={(event) => edit({ ...draft, hours: event.target.value })}
        />
      </Field>
      {!built.ok && built.errors.count && (
        <p role="alert" className="text-danger-ink">
          {built.errors.count}
        </p>
      )}
      {built.ok && built.items.length === 0 && (
        <p role="status" className="rounded-md bg-warning-tint p-3 text-warning-ink">
          With no rules, nobody can be ranked for this project.
        </p>
      )}

      {stale && (
        <div role="alert" className="rounded-md bg-warning-tint p-3 text-warning-ink">
          <p className="font-semibold">The saved rules have changed since you started editing.</p>
          {stale === 'failed' ? (
            <>
              <p>
                Your changes are still here, but we couldn't load the latest rules. You can't save
                until we can.
              </p>
              <Button className="mt-2" disabled={saving} onClick={loadLatest}>
                Load the latest rules
              </Button>
            </>
          ) : (
            <>
              <p>Your changes are still here. These were the latest rules when we checked.</p>
              <ul className="mt-1 list-disc pl-5">
                {summarise(stale.items).map((line) => (
                  <li key={line} className="wrap-anywhere">
                    {line}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {problem && (
        <p role="alert" className="text-danger-ink">
          {problem}
        </p>
      )}

      {asking && (
        <div role="alert" className="rounded-md border border-line p-3">
          <p className="font-semibold">Close without saving?</p>
          <p>Your changes to the rules will be lost.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button onClick={onKeepEditing}>Keep editing</Button>
            <Button variant="danger" onClick={onDiscard}>
              Discard changes
            </Button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-3">
        <Button disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          ref={saveButton}
          variant="primary"
          loading={saving}
          loadingLabel="Saving…"
          aria-disabled={saving || (!unadded && (!canSave || stale === 'failed')) || undefined}
          onClick={submit}
        >
          {stale !== null && stale !== 'failed' ? 'Replace with my rules' : 'Save rules'}
        </Button>
      </div>
    </div>
  );
}

function TagList({
  title,
  word,
  rules,
  options,
  onChange,
  total,
  typed,
  onType,
  input,
  saving,
  busy,
}: {
  title: string;
  /** Singular, such as "skill". */
  word: string;
  rules: TaggedRule[];
  options: readonly string[];
  onChange: (rules: TaggedRule[]) => void;
  /** All the rules in the draft, to stop at the limit. */
  total: number;
  typed: TypedTerm;
  onType: (typed: TypedTerm) => void;
  input: RefObject<HTMLInputElement | null>;
  saving: boolean;
  busy: RefObject<boolean>;
}) {
  const { text, error } = typed;
  const [importance, setImportance] = useState<Importance>('required');
  const listId = useId();

  function add() {
    if (busy.current) return;
    const tag = cleanTag(text);
    if (!options.includes(tag)) return onType({ text, error: `Choose a ${word} from the list.` });
    if (rules.some((rule) => rule.tag === tag))
      return onType({ text, error: `That ${word} is already listed.` });
    if (total >= MAX_RULES)
      return onType({ text, error: `A project can have up to ${MAX_RULES} rules.` });
    onChange([...rules, { id: newId(), tag, importance }]);
    onType({ text: '' });
  }

  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <h3 className="font-semibold">{title}</h3>
      {rules.length === 0 ? (
        <p className="text-ink-muted">None.</p>
      ) : (
        <ul className="flex list-none flex-col gap-2 p-0">
          {rules.map((rule) => (
            <li key={rule.id} className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 basis-32 font-medium wrap-anywhere">{rule.tag}</span>
              <Select
                aria-label={`How much ${rule.tag} matters`}
                className="w-auto"
                disabled={saving}
                options={IMPORTANCE}
                value={rule.importance}
                onChange={(event) =>
                  onChange(
                    rules.map((item) =>
                      item.id === rule.id
                        ? { ...item, importance: event.target.value as Importance }
                        : item,
                    ),
                  )
                }
              />
              <Button
                size="sm"
                aria-label={`Remove ${rule.tag}`}
                disabled={saving}
                onClick={() => {
                  if (busy.current) return;
                  onChange(rules.filter((item) => item.id !== rule.id));
                  // This button is about to go, so don't leave keyboard users lost.
                  input.current?.focus();
                }}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Form className="gap-2" onSubmit={add}>
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1 basis-40">
            <Field label={`Add a ${word}`} error={error}>
              <Input
                ref={input}
                list={listId}
                autoComplete="off"
                maxLength={100}
                disabled={saving}
                value={text}
                onChange={(event) => {
                  if (!busy.current) onType({ text: event.target.value });
                }}
              />
            </Field>
            <datalist id={listId}>
              {options
                .filter((option) => !rules.some(({ tag }) => tag === option))
                .map((option) => (
                  <option key={option} value={option} />
                ))}
            </datalist>
          </div>
          <div className="basis-36">
            <Field label="How much it matters">
              <Select
                options={IMPORTANCE}
                disabled={saving}
                value={importance}
                onChange={(event) => {
                  if (!busy.current) setImportance(event.target.value as Importance);
                }}
              />
            </Field>
          </div>
        </div>
        <div>
          <Button disabled={saving} type="submit">
            Add {word}
          </Button>
        </div>
      </Form>
    </section>
  );
}
