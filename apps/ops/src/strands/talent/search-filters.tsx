import { ActionRow, Button, Checkbox, Field, Form, Input, Select } from '@aptura/ui';
import { useId, useRef, useState, type RefObject } from 'react';
import type { createApi } from '../../trpc';

type Api = ReturnType<typeof createApi>;
export type SearchOptions = Awaited<ReturnType<Api['search']['options']['query']>>;
export type SearchRequest = Parameters<Api['search']['run']['mutate']>[0];
export type SearchFilters = Omit<SearchRequest, 'cursor' | 'limit'>;
type Match = 'any' | 'all';

const MAX_FILTERS = 20;
const ANY_TEST = 'any';

export interface FilterDraft extends Omit<SearchFilters, 'score'> {
  /** '' for no score filter, `any`, or an assessment's ID. */
  test: string;
  /** Typed text, so a half-typed number is never lost. */
  minimum: string;
}

export const emptyDraft = (): FilterDraft => ({
  skills: { terms: [], match: 'any' },
  domains: { terms: [], match: 'any' },
  projects: { ids: [], match: 'any' },
  test: '',
  minimum: '',
  includeBlocked: false,
  tiers: [],
});

const countOf = ({ skills, domains, projects }: FilterDraft) =>
  skills.terms.length + domains.terms.length + projects.ids.length;

/** What to send, or what to fix first. */
export function toFilters(draft: FilterDraft): SearchFilters | { error: string } {
  const { test, minimum, tiers, ...rest } = draft;
  // No tier filter is sent as no field, so older requests look the same.
  const filters = tiers === undefined || tiers.length === 0 ? rest : { ...rest, tiers };
  if (test === '') return { ...filters, score: null };
  const typed = minimum.trim();
  const score = /^\d{1,3}(\.\d{1,2})?$/.test(typed) ? Number(typed) : -1;
  if (score < 0 || score > 100) return { error: 'Enter a score from 0 to 100.' };
  return {
    ...filters,
    score: { assessmentId: test === ANY_TEST ? null : test, minimum: score },
  };
}

/** The same cleaning as the API: lower case, trimmed, single spaces. */
const clean = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');

const MATCH_OPTIONS = [
  { value: 'any', label: 'Any of these' },
  { value: 'all', label: 'All of these' },
];

export function SearchFiltersForm({
  draft,
  options,
  isSearching,
  onChange,
  onSearch,
}: {
  draft: FilterDraft;
  options: SearchOptions;
  isSearching: boolean;
  onChange: (draft: FilterDraft) => void;
  onSearch: (filters: SearchFilters) => void;
}) {
  const [scoreError, setScoreError] = useState<string | undefined>();
  const [skill, setSkill] = useState<TypedTerm>(NOTHING_TYPED);
  const [field, setField] = useState<TypedTerm>(NOTHING_TYPED);
  const skillInput = useRef<HTMLInputElement>(null);
  const fieldInput = useRef<HTMLInputElement>(null);
  const isFull = countOf(draft) >= MAX_FILTERS;

  function submit() {
    // Text that hasn't been added isn't a filter, so never search as if it was.
    for (const [typed, setTyped, input, word] of [
      [skill, setSkill, skillInput, 'skill'],
      [field, setField, fieldInput, 'field'],
    ] as const) {
      if (typed.text.trim() === '') continue;
      setTyped({ ...typed, error: `Add this ${word}, or clear the box.` });
      input.current?.focus();
      return;
    }
    const filters = toFilters(draft);
    if ('error' in filters) setScoreError(filters.error);
    else onSearch(filters);
  }
  const change = (next: Partial<FilterDraft>) => {
    setScoreError(undefined);
    onChange({ ...draft, ...next });
  };
  const usedProjects = options.projects.filter(({ id }) => !draft.projects.ids.includes(id));

  return (
    <section aria-labelledby="search-filters" className="flex min-w-0 flex-col gap-stack">
      <h2
        id="search-filters"
        className="font-heading text-[1.5rem] leading-tight tracking-[-0.01em]"
      >
        Filters
      </h2>
      <p className="text-ink-muted">
        Someone has to match every kind of filter you use. Skills and fields only count if the
        expert added them. Aptura hasn't checked them. People with no current passing score, or no
        record of working on a project you choose, can't match those filters.
      </p>
      {isFull && (
        <p role="status" className="rounded-md bg-info-tint p-3 text-info-ink">
          You can use up to {MAX_FILTERS} skills, fields and projects. Remove one to add another.
        </p>
      )}
      <TermFilter
        title="Skills"
        word="skill"
        value={draft.skills}
        options={options.skills}
        isFull={isFull}
        typed={skill}
        onType={setSkill}
        inputRef={skillInput}
        onChange={(skills) => change({ skills })}
      />
      <TermFilter
        title="Fields"
        word="field"
        value={draft.domains}
        options={options.domains}
        isFull={isFull}
        typed={field}
        onType={setField}
        inputRef={fieldInput}
        onChange={(domains) => change({ domains })}
      />

      <section aria-label="Past scores" className="flex min-w-0 flex-col gap-2">
        <h3 className="font-semibold">Past scores</h3>
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1 basis-48">
            <Field
              label="Test"
              hint={options.more.assessments ? 'Only the 200 newest tests are listed.' : undefined}
            >
              <Select
                options={[
                  { value: '', label: "Don't filter by score" },
                  { value: ANY_TEST, label: 'Any test' },
                  ...options.assessments.map(({ id, title }) => ({ value: id, label: title })),
                ]}
                value={draft.test}
                onChange={(event) => change({ test: event.target.value })}
              />
            </Field>
          </div>
          {draft.test !== '' && (
            <div className="basis-40">
              <Field
                label="Lowest score"
                hint="Must be a current pass. A newer fail in the same test replaces it."
                error={scoreError}
              >
                <Input
                  inputMode="decimal"
                  value={draft.minimum}
                  onChange={(event) => change({ minimum: event.target.value })}
                />
              </Field>
            </div>
          )}
        </div>
      </section>

      <section aria-label="Past projects" className="flex min-w-0 flex-col gap-2">
        <h3 className="font-semibold">Past projects</h3>
        <Chosen
          items={draft.projects.ids.map((id) => ({
            id,
            name: options.projects.find((project) => project.id === id)?.name ?? 'Project',
          }))}
          onRemove={(id) =>
            change({
              projects: {
                ...draft.projects,
                ids: draft.projects.ids.filter((other) => other !== id),
              },
            })
          }
        />
        <MatchChoice
          label="Match these projects"
          count={draft.projects.ids.length}
          value={draft.projects.match}
          onChange={(match) => change({ projects: { ...draft.projects, match } })}
        />
        <Field
          label="Add a project"
          hint={
            options.more.projects
              ? 'Only the 200 newest projects that people have worked on are listed. Some reasons for leaving are private, so those assignments are never used.'
              : 'Some reasons for leaving are private, so those assignments are never used.'
          }
        >
          <Select
            placeholder={usedProjects.length === 0 ? 'No projects to choose' : 'Choose a project'}
            options={usedProjects.map(({ id, name }) => ({ value: id, label: name }))}
            value=""
            disabled={isFull || usedProjects.length === 0}
            onChange={(event) => {
              const id = event.target.value;
              if (id === '' || isFull) return;
              change({ projects: { ...draft.projects, ids: [...draft.projects.ids, id] } });
            }}
          />
        </Field>
      </section>

      <Field
        label="Re-staff tier"
        hint="From the newest quality review. Experts aren't shown tier names in the app, but tiers are part of their record and are disclosed if they ask for their data."
      >
        <Select
          placeholder="Any tier, or not reviewed"
          options={options.tiers.map(({ value, label }) => ({ value, label }))}
          value={draft.tiers?.[0] ?? ''}
          onChange={(event) => {
            const value = options.tiers.find((tier) => tier.value === event.target.value)?.value;
            change({ tiers: value === undefined ? [] : [value] });
          }}
        />
      </Field>

      <Checkbox
        label="Include people who are blocked"
        hint="They're marked. Active and paused people are always included."
        checked={draft.includeBlocked}
        onCheckedChange={(includeBlocked) => change({ includeBlocked })}
      />

      <ActionRow>
        <Button variant="primary" loading={isSearching} loadingLabel="Searching…" onClick={submit}>
          Search
        </Button>
        <Button
          onClick={() => {
            setSkill(NOTHING_TYPED);
            setField(NOTHING_TYPED);
            change(emptyDraft());
          }}
        >
          Clear filters
        </Button>
      </ActionRow>
    </section>
  );
}

function MatchChoice({
  label,
  count,
  value,
  onChange,
}: {
  label: string;
  count: number;
  value: Match;
  onChange: (match: Match) => void;
}) {
  // With one or none, both choices mean the same.
  if (count < 2) return null;
  return (
    <div className="max-w-60">
      <Field label={label}>
        <Select
          options={MATCH_OPTIONS}
          value={value}
          onChange={(event) => onChange(event.target.value as Match)}
        />
      </Field>
    </div>
  );
}

function Chosen({
  items,
  onRemove,
}: {
  items: readonly { id: string; name: string }[];
  onRemove: (id: string) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  return (
    // It takes focus when an item is removed, so keyboard users aren't lost.
    <div ref={list} tabIndex={-1}>
      {items.length === 0 ? (
        <p className="text-ink-muted">None.</p>
      ) : (
        <ul className="flex list-none flex-col gap-2 p-0">
          {items.map(({ id, name }) => (
            <li key={id} className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 font-medium wrap-anywhere">{name}</span>
              <Button
                size="sm"
                aria-label={`Remove ${name}`}
                onClick={() => {
                  onRemove(id);
                  list.current?.focus();
                }}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A skill or field that's typed, but not added yet. */
interface TypedTerm {
  text: string;
  error: string | undefined;
}
const NOTHING_TYPED: TypedTerm = { text: '', error: undefined };

function TermFilter({
  title,
  word,
  value,
  options,
  isFull,
  typed: { text, error },
  onType,
  inputRef,
  onChange,
}: {
  title: string;
  /** Singular, such as "skill". */
  word: string;
  value: SearchFilters['skills'];
  options: readonly string[];
  isFull: boolean;
  typed: TypedTerm;
  onType: (typed: TypedTerm) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  onChange: (value: SearchFilters['skills']) => void;
}) {
  const listId = useId();
  const setError = (message: string) => onType({ text, error: message });

  function add() {
    const term = clean(text);
    if (!options.includes(term)) return setError(`Choose a ${word} from the list.`);
    if (value.terms.includes(term)) return setError(`You've already added that ${word}.`);
    if (isFull) return setError(`Remove something to add another ${word}.`);
    onChange({ ...value, terms: [...value.terms, term] });
    onType(NOTHING_TYPED);
  }

  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <h3 className="font-semibold">{title}</h3>
      <Chosen
        items={value.terms.map((term) => ({ id: term, name: term }))}
        onRemove={(term) =>
          onChange({ ...value, terms: value.terms.filter((other) => other !== term) })
        }
      />
      <MatchChoice
        label={`Match these ${word}s`}
        count={value.terms.length}
        value={value.match}
        onChange={(match) => onChange({ ...value, match })}
      />
      <Form className="gap-2" onSubmit={add}>
        <Field
          label={`Add a ${word}`}
          hint="More specific ones match too. Start typing, then choose one from the list."
          error={error}
        >
          <Input
            ref={inputRef}
            list={listId}
            autoComplete="off"
            maxLength={100}
            value={text}
            onChange={(event) => onType({ text: event.target.value, error: undefined })}
          />
        </Field>
        <datalist id={listId}>
          {options
            .filter((option) => !value.terms.includes(option))
            .map((option) => (
              <option key={option} value={option} />
            ))}
        </datalist>
        <div>
          <Button type="submit">Add {word}</Button>
        </div>
      </Form>
    </section>
  );
}
