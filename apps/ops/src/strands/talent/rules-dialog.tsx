import { Button, Dialog, Field, Form, Input, Select } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useBlocker } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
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
import { LoadProblem } from './talent-support';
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
  /** Called after the rules are saved, so the ranking can start again. */
  onSaved: () => void;
}) {
  const dirty = useRef(false);
  const [asking, setAsking] = useState(false);
  // Escape, the close button and Cancel all ask first when there are edits.
  const change = (next: boolean) => {
    if (!next && dirty.current) {
      setAsking(true);
      return;
    }
    setAsking(false);
    onOpenChange(next);
  };
  // So do links, the Back button, and reloading or closing the tab.
  useBlocker({
    shouldBlockFn: () =>
      dirty.current &&
      !window.confirm('Leave without saving? Your changes to the rules will be lost.'),
    enableBeforeUnload: () => dirty.current,
  });
  return (
    <Dialog
      open={open}
      onOpenChange={change}
      title="Edit rules"
      description="These rules apply to everyone on this project, not just the people you can see here."
      className="max-w-2xl"
    >
      {open && (
        <RulesBody
          projectId={projectId}
          asking={asking}
          reportDirty={(value) => {
            dirty.current = value;
          }}
          onKeepEditing={() => setAsking(false)}
          onDiscard={() => {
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
  onSaved: () => void;
};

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
  if (rules.isPending || options.isPending) return <p role="status">Loading the rules…</p>;
  if (!rules.data || !options.data) {
    return (
      <LoadProblem
        error={rules.error ?? options.error}
        subject="the rules"
        onRetry={() => Promise.all([rules.refetch(), options.refetch()])}
      />
    );
  }
  return <Editor projectId={projectId} saved={rules.data} options={options.data} {...controls} />;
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
}: { projectId: string; saved: RulesView; options: TermOptions } & Controls) {
  const scope = usePrivateApi();
  const [initial] = useState<Draft>(() => toDraft(saved.items));
  const [draft, setDraft] = useState<Draft>(initial);
  // The revision our save will be checked against. It moves on if someone else saved first.
  const [base, setBase] = useState({ revision: saved.revision, items: saved.items });
  const [problem, setProblem] = useState<string | null>(null);
  const [stale, setStale] = useState<{ items: Requirement[] } | 'failed' | null>(null);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const built = toItems(draft);
  const changed = built.ok && fingerprint(built.items) !== fingerprint(base.items);
  const edited = JSON.stringify(draft) !== JSON.stringify(initial);
  useEffect(() => {
    reportDirty(edited);
    return () => reportDirty(false);
  }, [edited, reportDirty]);

  const edit = (next: Draft) => {
    setDraft(next);
    setProblem(null);
  };

  /** Our save may have worked even if its reply was lost. Then there's nothing left to do. */
  async function loadLatest(sent: readonly Requirement[]) {
    try {
      const latest = await scope.rpc.matching.getRules.query({ projectId });
      if (!active.current) return;
      if (fingerprint(latest.items) === fingerprint(sent)) {
        onSaved();
        return;
      }
      setBase({ revision: latest.revision, items: latest.items });
      setStale({ items: latest.items });
    } catch {
      if (active.current) setStale('failed');
    }
  }

  async function save() {
    if (!built.ok || !changed || stale === 'failed') return;
    const { items } = built;
    setProblem(null);
    try {
      await scope.rpc.matching.saveRules.mutate({
        projectId,
        expectedRevision: base.revision,
        items,
      });
      if (active.current) onSaved();
    } catch (error) {
      if (!active.current) return;
      const { reason, message, uncertain } = describeProblem(error);
      if (reason === 'stale_revision') {
        // Keep every edit. Only the revision we save against moves on.
        await loadLatest(items);
      } else if (reason === 'unsupported_rule') {
        setProblem(
          "This project now has a saved rule that can't be used, so nothing was saved. You can't fix this here. Ask the Aptura team to correct the rule.",
        );
      } else if (reason === 'unknown_term' || reason === 'invalid_input') {
        setProblem(
          "One of the rules can't be used, so nothing was saved. Check them, then try again.",
        );
      } else if (uncertain) {
        setProblem(
          "We couldn't tell if your rules were saved. Your changes are still here. Try again, and we'll check first.",
        );
      } else {
        setProblem(`${message} Nothing was saved. Your changes are still here.`);
      }
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {saved.source === 'project' && base.revision === 0 && (
        <p className="rounded-md bg-info-tint p-3 text-info-ink">
          No rules are saved yet, so these come from the project's own skills and fields.
          {saved.ignored > 0 && " Some aren't on our list, so they weren't used."}
        </p>
      )}
      <p className="text-ink-muted">
        Skills and fields only change the score. They never move anyone out of the ranking. The
        minimum free hours can.
      </p>

      <TagList
        title="Skills"
        word="skill"
        rules={draft.skills}
        options={options.skills}
        onChange={(skills) => edit({ ...draft, skills })}
        total={ruleCount(draft)}
      />
      <TagList
        title="Fields"
        word="field"
        rules={draft.domains}
        options={options.domains}
        onChange={(domains) => edit({ ...draft, domains })}
        total={ruleCount(draft)}
      />
      <Field
        label="Minimum free hours a week"
        optional
        hint="People with fewer free hours don't meet this rule. People whose hours aren't known need checking."
        error={built.ok ? undefined : built.errors.hours}
      >
        <Input
          inputMode="numeric"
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
          <p className="font-semibold">Someone else saved rules while you were editing.</p>
          {stale === 'failed' ? (
            <>
              <p>
                Your changes are still here, but we couldn't load the latest rules. You can't save
                until we can.
              </p>
              <Button
                className="mt-2"
                onClick={() => (built.ok ? loadLatest(built.items) : undefined)}
              >
                Load the latest rules
              </Button>
            </>
          ) : (
            <>
              <p>Your changes are still here. Saving will replace these rules:</p>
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
        <Button onClick={onCancel}>Cancel</Button>
        <Button
          variant="primary"
          loadingLabel="Saving…"
          aria-disabled={!changed || stale === 'failed' ? true : undefined}
          onClick={save}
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
}: {
  title: string;
  /** Singular, such as "skill". */
  word: string;
  rules: TaggedRule[];
  options: readonly string[];
  onChange: (rules: TaggedRule[]) => void;
  /** All the rules in the draft, to stop at the limit. */
  total: number;
}) {
  const [text, setText] = useState('');
  const [importance, setImportance] = useState<Importance>('required');
  const [error, setError] = useState<string | undefined>();
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);

  function add() {
    const tag = cleanTag(text);
    if (!options.includes(tag)) return setError(`Choose a ${word} from the list.`);
    if (rules.some((rule) => rule.tag === tag)) return setError(`That ${word} is already listed.`);
    if (total >= MAX_RULES) return setError(`A project can have up to ${MAX_RULES} rules.`);
    onChange([...rules, { id: newId(), tag, importance }]);
    setText('');
    setError(undefined);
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
                onClick={() => {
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
                value={text}
                onChange={(event) => {
                  setText(event.target.value);
                  setError(undefined);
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
                value={importance}
                onChange={(event) => setImportance(event.target.value as Importance)}
              />
            </Field>
          </div>
        </div>
        <div>
          <Button type="submit">Add {word}</Button>
        </div>
      </Form>
    </section>
  );
}
