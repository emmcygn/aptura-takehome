import { Badge, Button, ErrorState, Field, Select, TextLink, type BadgeTone } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { createApi } from '../../trpc';
import {
  emptyDraft,
  SearchFiltersForm,
  type SearchFilters,
  type SearchOptions,
} from './search-filters';
import {
  isUuid,
  LoadProblem,
  plural,
  StaffingNote,
  staffingPath,
  watchAccess,
} from './talent-support';

type Api = ReturnType<typeof createApi>;
type SearchPage = Awaited<ReturnType<Api['search']['run']['mutate']>>;
type SearchRow = SearchPage['rows'][number];

const PAGE_SIZE = 25;

const POOL: Record<SearchRow['poolStatus'], { label: string; tone: BadgeTone }> = {
  active: { label: 'Active', tone: 'success' },
  paused: { label: 'Paused', tone: 'warning' },
  blocked: { label: 'Blocked', tone: 'danger' },
};

/** One search from the start. Results are only kept in memory, while it's open. */
interface Search {
  filters: SearchFilters;
  rows: SearchRow[];
  /** Null once everyone has been searched. Undefined before the first reply. */
  nextCursor: string | null | undefined;
  /** The last request stopped early. */
  partial: boolean;
  error: unknown;
}

export function SearchPool({ options }: { options: SearchOptions }) {
  const scope = usePrivateApi();
  const [draft, setDraft] = useState(emptyDraft);
  const [search, setSearch] = useState<Search | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const running = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const next = useRef<HTMLDivElement>(null);
  useEffect(
    () => () => {
      if (running.current === null) return;
      // This also runs when the page is hidden. It can be shown again with the
      // same state, so it must never still say it's searching.
      running.current.abort();
      running.current = null;
      setIsSearching(false);
      setSearch((current) => (current?.nextCursor === undefined ? null : current));
    },
    [],
  );

  function stop() {
    running.current?.abort();
    running.current = null;
    setIsSearching(false);
  }

  /** Continues this search. A late reply to a stopped search is ignored. */
  async function load(current: Search) {
    stop();
    const controller = new AbortController();
    running.current = controller;
    setIsSearching(true);
    setSearch({ ...current, error: null });
    const isCurrent = () => running.current === controller && !controller.signal.aborted;
    try {
      const { nextCursor } = current;
      const page = await watchAccess(
        scope.queryClient,
        scope.rpc.search.run.mutate(
          {
            ...current.filters,
            limit: PAGE_SIZE,
            ...(nextCursor === undefined || nextCursor === null ? {} : { cursor: nextCursor }),
          },
          { signal: controller.signal },
        ),
        controller.signal,
      );
      if (!isCurrent()) return;
      // Someone can't be found twice, but never show a person twice if they are.
      const seen = new Set(current.rows.map(({ expertId }) => expertId));
      setSearch({
        ...current,
        rows: [...current.rows, ...page.rows.filter(({ expertId }) => !seen.has(expertId))],
        nextCursor: page.nextCursor,
        partial: page.partial,
        error: null,
      });
      if (current.nextCursor === undefined) heading.current?.focus();
    } catch (error) {
      if (isCurrent()) setSearch({ ...current, error });
    } finally {
      if (isCurrent()) {
        running.current = null;
        setIsSearching(false);
      }
    }
  }

  const start = (filters: SearchFilters) =>
    load({ filters, rows: [], nextCursor: undefined, partial: false, error: null });

  return (
    <div className="flex min-w-0 flex-col gap-stack">
      <p>
        Search everyone in the expert pool. The newest accounts come first, and nobody gets a match
        score. Being in the results doesn't mean someone can be used for a project.
      </p>
      <SearchFiltersForm
        draft={draft}
        options={options}
        isSearching={isSearching}
        onChange={(next) => {
          // These results are for the old filters.
          stop();
          setSearch(null);
          setDraft(next);
        }}
        onSearch={start}
      />
      <section aria-labelledby="search-results" className="flex min-w-0 flex-col gap-stack">
        <h2
          id="search-results"
          ref={heading}
          tabIndex={-1}
          className="font-heading text-[1.5rem] leading-tight tracking-[-0.01em] wrap-anywhere"
        >
          Results
        </h2>
        <div role="status">
          {isSearching ? (
            <p>Searching…</p>
          ) : search === null ? (
            <p className="text-ink-muted">Choose some filters, or search everyone.</p>
          ) : (
            <Summary search={search} />
          )}
        </div>
        <StaffingNote />
        {search !== null && search.rows.length > 0 && (
          <>
            <StaffingPageLink />
            <ul className="flex list-none flex-col gap-3 p-0">
              {search.rows.map((row) => (
                <ResultCard key={row.expertId} row={row} />
              ))}
            </ul>
          </>
        )}
        {search !== null && (
          // It takes focus when its button goes away, so keyboard users aren't lost.
          <div ref={next} tabIndex={-1}>
            {!isSearching && (
              <Next
                search={search}
                onContinue={() => {
                  next.current?.focus();
                  return load(search);
                }}
                onRestart={() => {
                  next.current?.focus();
                  return start(search.filters);
                }}
              />
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function Summary({ search: { rows, nextCursor, partial, error } }: { search: Search }) {
  // Only a finished search that started at the beginning can say nobody matches.
  if (nextCursor === null) {
    return rows.length === 0 ? (
      <p className="font-medium">No experts match these filters</p>
    ) : (
      <p>{plural(rows.length, 'match', 'matches')} found. Everyone has been searched.</p>
    );
  }
  if (nextCursor === undefined) return error === null ? null : <p>The search didn't finish.</p>;
  return (
    <p>
      {rows.length === 0
        ? 'No matches found so far, but not everyone has been searched.'
        : `${plural(rows.length, 'match', 'matches')} found so far. There may be more.`}
      {partial && ' This search stopped early because there was a lot to check.'}
    </p>
  );
}

function Next({
  search: { nextCursor, partial, error },
  onContinue,
  onRestart,
}: {
  search: Search;
  onContinue: () => unknown;
  onRestart: () => unknown;
}) {
  if (error !== null) {
    const { reason, message } = describeProblem(error);
    // The filters worked before, so it's the saved place in the search that was refused.
    const isRefused = reason === 'invalid_input' && typeof nextCursor === 'string';
    if (reason === 'results_changed' || isRefused) {
      return (
        <div role="alert" className="rounded-md bg-warning-tint p-3 text-warning-ink">
          <p>
            {isRefused ? "This search can't be continued." : 'This search is too old to continue.'}{' '}
            The matches above may have changed.
          </p>
          <Button className="mt-2" onClick={onRestart}>
            Search again
          </Button>
        </div>
      );
    }
    return (
      <ErrorState
        title="We couldn't finish this search"
        message={
          reason === 'unknown_term' || reason === 'invalid_input'
            ? "One of these filters can't be used. Change the filters, then search again."
            : message
        }
        onRetry={onContinue}
      />
    );
  }
  if (nextCursor === null || nextCursor === undefined) return null;
  return (
    <div className="flex flex-col gap-2">
      <div>
        <Button onClick={onContinue}>{partial ? 'Keep searching' : 'Show more'}</Button>
      </div>
      <p className="text-sm text-ink-muted">
        Each part of the search uses the latest details. If someone's details change between parts,
        the search can miss them. Search again to start from the beginning.
      </p>
    </div>
  );
}

/** Chooses a project only to link to its staffing page. Nothing else uses the choice. */
function StaffingPageLink() {
  const scope = usePrivateApi();
  const [projectId, setProjectId] = useState('');
  const projects = useQuery({
    ...scope.query(['talent', 'search-projects'], (rpc, signal) =>
      rpc.matching.listProjects.query(undefined, { signal }),
    ),
    gcTime: 0,
  });
  // An ordinary error when reloading keeps the last list. Losing access clears the whole page.
  const open = projects.data?.projects ?? [];
  const chosen = open.find(({ id }) => id === projectId);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {projects.isError && (
        <LoadProblem
          error={projects.error}
          subject="the projects"
          onRetry={() => projects.refetch()}
        />
      )}
      {(projects.data || !projects.isError) && (
        <Field
          label="Next project"
          hint={projects.data?.more ? 'Only the 50 newest open projects are listed.' : undefined}
        >
          <Select
            options={[
              {
                value: '',
                label:
                  projects.isPending || open.length > 0
                    ? 'Choose a project'
                    : 'There are no open projects',
              },
              ...open.map(({ id, name, status }) => ({
                value: id,
                label: status === 'draft' ? `${name} (draft)` : name,
              })),
            ]}
            value={chosen?.id ?? ''}
            onChange={(event) => setProjectId(event.target.value)}
          />
        </Field>
      )}
      {chosen && isUuid(chosen.id) && (
        <p>
          <TextLink href={staffingPath(chosen.id)}>Open the project's staffing page</TextLink>
        </p>
      )}
    </div>
  );
}

const FILTER_WORDS: Record<SearchRow['reasons'][number]['filter'], string> = {
  skill: 'Skill',
  field: 'Field',
  score: 'Past score',
  project: 'Past project',
  quality: 'Past performance',
};

function ResultCard({ row }: { row: SearchRow }) {
  const { label, tone } = POOL[row.poolStatus];
  return (
    <li className="min-w-0 rounded-xl border border-line bg-canvas p-card">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="min-w-0 font-semibold wrap-anywhere">
          {isUuid(row.expertId) ? (
            <TextLink href={`/profiles/experts/${row.expertId}`}>{row.name}</TextLink>
          ) : (
            row.name
          )}
        </h3>
        <Badge tone={tone}>{`Pool: ${label}`}</Badge>
      </div>
      {row.reasons.length > 0 && (
        <ul
          aria-label={`Why ${row.name} matched`}
          className="mt-3 flex flex-col gap-2 border-t border-line-soft pt-3"
        >
          {row.reasons.map((reason) => (
            <li key={`${reason.filter}:${reason.label}:${reason.detail}`} className="wrap-anywhere">
              <span className="font-medium">
                {FILTER_WORDS[reason.filter]}: {reason.label}
              </span>
              <span className="block text-ink-muted">{reason.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
