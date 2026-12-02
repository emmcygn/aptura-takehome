import {
  ActionRow,
  Button,
  CardSkeleton,
  Checkbox,
  EmptyState,
  Loading,
  Tabs,
  TextLink,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { usePrivateApi } from '../../router';
import { MatchRowCard } from './match-row';
import { RulesDialog } from './rules-dialog';
import { summarise } from './rules-draft';
import type { MatchGroup } from './talent-types';
import {
  AccessBoundary,
  failureKind,
  failureReason,
  isUuid,
  LoadProblem,
  plural,
  refreshRanking,
  StaffingNote,
  staffingPath,
  when,
} from './talent-support';

const PAGE_SIZE = 20;

const GROUPS: readonly { value: MatchGroup; label: string }[] = [
  { value: 'ranked', label: 'Ranked' },
  { value: 'needs_checking', label: 'Needs checking' },
  { value: 'excluded', label: "Doesn't meet a ranking check" },
];

/** Every answer is for one visit. Nothing is kept after leaving, so old results can't come back. */
const FRESH = { staleTime: Infinity, gcTime: 0 } as const;

/**
 * The ranking for one project. It is shown on the staffing page and on `/matching/$projectId`.
 * `currentPath` is the page it sits on, so it can avoid linking a page to itself.
 */
export function MatchingSection({
  projectId,
  currentPath,
}: {
  projectId: string | undefined;
  currentPath: string;
}) {
  if (!isUuid(projectId)) {
    return (
      <EmptyState
        title="We couldn't find this project"
        description="Open the ranking from a project, so it knows which project to use."
      />
    );
  }
  // A new project starts from a clean page, so nothing from the last one can leak across.
  return (
    <AccessBoundary
      key={projectId}
      subject="this ranking"
      note="Any rule changes you hadn't saved were cleared. If you'd just saved rules, the save may still go through, so check them once you have access."
    >
      <Ranking projectId={projectId} currentPath={currentPath} />
    </AccessBoundary>
  );
}

function Ranking({ projectId, currentPath }: { projectId: string; currentPath: string }) {
  const scope = usePrivateApi();
  const [group, setGroup] = useState<MatchGroup>('ranked');
  const [includePipeline, setIncludePipeline] = useState(false);
  const [includeUnavailable, setIncludeUnavailable] = useState(false);
  // One entry per page we have visited. The last one is the page on show.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  // Refreshing changes this, which asks for a brand new page 1.
  const [generation, setGeneration] = useState(0);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [refreshAfterSave, setRefreshAfterSave] = useState(false);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const cursor = cursors.at(-1);

  const matches = useQuery({
    ...scope.query(
      [
        'talent',
        'matches',
        projectId,
        group,
        includePipeline,
        includeUnavailable,
        cursor ?? null,
        generation,
      ],
      (rpc, signal) =>
        rpc.matching.list.query(
          {
            projectId,
            group,
            includePipeline,
            ...(includeUnavailable ? { includeUnavailable: true } : {}),
            limit: PAGE_SIZE,
            ...(cursor ? { cursor } : {}),
          },
          { signal },
        ),
    ),
    ...FRESH,
  });
  // Never show people from an earlier answer next to an error.
  const page = matches.isError ? undefined : matches.data;
  const reason = matches.isError ? failureReason(matches.error) : undefined;

  // This only finds out if access has ended or the saved rules can't be used. Its rules are
  // never shown, because they might not be the ones this ranking used.
  const rules = useQuery({
    ...scope.query(['talent', 'rules', projectId, generation], (rpc, signal) =>
      rpc.matching.getRules.query({ projectId }, { signal }),
    ),
    ...FRESH,
  });
  const isUnsupported =
    reason === 'unsupported_rule' ||
    (rules.isError && failureReason(rules.error) === 'unsupported_rule');

  // The rules always come from the same reply as the people, so an error shows neither.
  const rulesInUse = page?.rules;

  // Remember the counts and project name from the last page of this view, so the tabs do not
  // go blank while another tab loads.
  const view = `${String(includePipeline)}:${String(includeUnavailable)}:${generation}`;
  const [known, setKnown] = useState<{
    view: string;
    counts: NonNullable<typeof page>['counts'];
    name: string;
  } | null>(null);
  if (page && (known?.view !== view || known.counts !== page.counts)) {
    setKnown({ view, counts: page.counts, name: page.project.name });
  }
  const counts = known?.view === view && !matches.isError ? known.counts : undefined;
  const projectName = known?.name ?? page?.project.name;

  const rows = page?.rows ?? [];

  // Another account sees the note and link only once its own first reply is back. After that
  // they stay while other pages load. A project that can't be found gets no link.
  const showsNote = known !== null || !matches.isPending;
  const isMissing = matches.isError && failureKind(matches.error) === 'not_found';
  const staffing = staffingPath(projectId);
  const isStaffingPage = currentPath.replace(/\/+$/, '') === staffing;

  // After moving page or refreshing, focus the results once they've loaded.
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  const isLoading = matches.isPending;
  useEffect(() => {
    if (!moved.current || isLoading) return;
    moved.current = false;
    heading.current?.focus();
  }, [cursor, generation, isLoading]);

  const notice = refreshAfterSave
    ? matches.isPending
      ? 'Rules saved. Refreshing the list…'
      : matches.isError
        ? "Rules saved, but the list couldn't be refreshed."
        : 'Rules saved. The list and the rules below are up to date.'
    : null;

  function refresh(afterSave = false) {
    moved.current = true;
    setRefreshAfterSave(afterSave);
    setCursors([undefined]);
    setGeneration((value) => value + 1);
  }
  function changeGroup(next: MatchGroup) {
    if (!matches.isPending) setRefreshAfterSave(false);
    setGroup(next);
    setCursors([undefined]);
  }
  function changePipeline(next: boolean) {
    if (!matches.isPending) setRefreshAfterSave(false);
    setIncludePipeline(next);
    setCursors([undefined]);
  }
  function changeUnavailable(next: boolean) {
    if (!matches.isPending) setRefreshAfterSave(false);
    setIncludeUnavailable(next);
    setCursors([undefined]);
  }

  const first = rows[0]?.position;
  const last = rows.at(-1)?.position;
  const total = counts?.[group];

  const body = (
    <div className="flex min-w-0 flex-col gap-stack">
      {matches.isPending && (
        <Loading label="Loading people…">
          <CardSkeleton />
          <CardSkeleton />
        </Loading>
      )}
      {reason === 'results_changed' && (
        <div role="alert" className="rounded-lg border border-line bg-warning-tint p-card">
          <p className="font-semibold text-warning-ink">The results changed</p>
          <p className="mt-1 text-warning-ink">
            Someone's details, a rule or a result changed while you were looking, so this page is
            out of date. Refresh to see the latest results. You'll start again from page 1.
          </p>
          <Button className="mt-3" variant="primary" onClick={() => refresh()}>
            Refresh
          </Button>
        </div>
      )}
      {reason === 'no_usable_rules' && (
        <EmptyState
          title="This project has no usable rules"
          titleAs="h3"
          description="Nobody can be ranked until it has at least one skill, field or minimum number of hours."
          action={<Button onClick={() => setRulesOpen(true)}>Add rules</Button>}
        />
      )}
      {matches.isError && reason !== 'results_changed' && reason !== 'no_usable_rules' && (
        <LoadProblem
          error={matches.error}
          subject="this ranking"
          onRetry={() => matches.refetch()}
        />
      )}
      {page && rows.length === 0 && (
        <NoRows
          group={group}
          counts={page.counts}
          includePipeline={includePipeline}
          onShow={changeGroup}
        />
      )}
      {page && rows.length > 0 && (
        <>
          <h3 className="text-ui font-semibold">
            {GROUPS.find((item) => item.value === group)?.label}
            {first !== undefined && last !== undefined && total !== undefined && (
              <span className="font-normal text-ink-muted">
                {' '}
                · showing {first} to {last} of {total}
              </span>
            )}
          </h3>
          <ul className="flex list-none flex-col gap-3 p-0">
            {rows.map((row) => (
              <MatchRowCard key={row.expertId} row={row} />
            ))}
          </ul>
          <nav aria-label="More people" className="flex flex-wrap items-center gap-2">
            <Button
              aria-disabled={cursors.length === 1 || undefined}
              onClick={() => {
                if (cursors.length === 1) return;
                moved.current = true;
                setRefreshAfterSave(false);
                setCursors(cursors.slice(0, -1));
              }}
            >
              Previous page
            </Button>
            <span className="text-sm text-ink-muted">Page {cursors.length}</span>
            <Button
              aria-disabled={page.nextCursor === null || undefined}
              onClick={() => {
                if (page.nextCursor === null) return;
                moved.current = true;
                setRefreshAfterSave(false);
                setCursors([...cursors, page.nextCursor]);
              }}
            >
              Next page
            </Button>
          </nav>
        </>
      )}
    </div>
  );

  return (
    <section aria-labelledby={`ranking-${projectId}`} className="flex min-w-0 flex-col gap-stack">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2
            id={`ranking-${projectId}`}
            ref={heading}
            tabIndex={-1}
            className="font-heading text-[1.5rem] leading-tight tracking-[-0.01em] wrap-anywhere"
          >
            {projectName ? `Matches: ${projectName}` : 'Matches'}
          </h2>
          {page && <p className="text-ink-muted">As of {when(page.asOf)}.</p>}
        </div>
        <ActionRow>
          {!isUnsupported && <Button onClick={() => setRulesOpen(true)}>Edit rules</Button>}
          <Button onClick={() => refresh()}>Refresh</Button>
        </ActionRow>
      </div>

      <p className="text-ink-muted">
        This list helps ops decide who to look at first. It orders the list. People with a
        do-not-re-staff tier are left out; a person should confirm that tier first. It uses the
        skills and fields experts add, which Aptura hasn't checked, and past results and projects.
        It also checks hours available for ranking, but other work might not be included. It doesn't
        use CVs. Scores only compare people on this project, so don't compare them with scores on
        another project.
      </p>

      {showsNote && (
        <div className="flex min-w-0 flex-col gap-2">
          <StaffingNote />
          {isMissing ? null : isStaffingPage ? (
            <p className="text-ink-muted">You're on the project's staffing page.</p>
          ) : (
            <p>
              <TextLink href={staffing}>Open the project's staffing page</TextLink>
            </p>
          )}
        </div>
      )}

      <div role="status">
        {notice && <p className="rounded-md bg-info-tint p-3 text-info-ink">{notice}</p>}
      </div>

      {rulesInUse && (
        <section aria-label="Rules in use" className="rounded-md border border-line p-3">
          <h3 className="font-semibold">Rules in use</h3>
          <p className="text-sm text-ink-muted">
            {rulesInUse.source === 'saved'
              ? 'Saved for this project.'
              : "No rules are saved, so these come from the project's own skills and fields."}
          </p>
          <ul className="mt-1 list-disc pl-5">
            {summarise(rulesInUse.items).map((line) => (
              <li key={line} className="wrap-anywhere">
                {line}
              </li>
            ))}
          </ul>
          {rulesInUse.ignored > 0 && (
            <p className="mt-2 rounded-md bg-warning-tint p-2 text-warning-ink">
              Some of this project's tags weren't used ({rulesInUse.ignored}), because they aren't
              on our list of skills and fields.
            </p>
          )}
        </section>
      )}

      <Checkbox
        label="Include people without a ready or staffed application"
        checked={includePipeline}
        onCheckedChange={changePipeline}
      />
      <Checkbox
        label="Include people who said they’re not available right now"
        checked={includeUnavailable}
        onCheckedChange={changeUnavailable}
      />

      <Tabs
        label="Groups of people"
        value={group}
        onValueChange={changeGroup}
        items={GROUPS.map(({ value, label }) => ({
          value,
          label,
          ...(counts ? { count: counts[value] } : {}),
          content: value === group ? body : null,
        }))}
      />

      <RulesDialog
        projectId={projectId}
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        onSaved={() => {
          if (active.current) {
            setRulesOpen(false);
            refresh(true);
            return;
          }
          // They left. If they've since come back to this project, only refresh its data.
          refreshRanking(scope.queryClient, projectId);
        }}
      />
    </section>
  );
}

function NoRows({
  group,
  counts,
  includePipeline,
  onShow,
}: {
  group: MatchGroup;
  counts: Record<MatchGroup, number>;
  includePipeline: boolean;
  onShow: (group: MatchGroup) => void;
}) {
  if (group !== 'ranked') {
    return (
      <EmptyState
        title="No one is in this group"
        titleAs="h3"
        description="Anyone who was looked at is in one of the other groups."
      />
    );
  }
  const others = GROUPS.filter(({ value }) => value !== 'ranked' && counts[value] > 0);
  return (
    <EmptyState
      title="No one is ranked yet"
      titleAs="h3"
      description={
        <>
          {others.length > 0
            ? `${others.map(({ value, label }) => `${plural(counts[value], 'person', 'people')} under ${label}`).join(' and ')}. `
            : 'There was no one to look at. '}
          {!includePipeline &&
            "People without a ready or staffed application aren't included unless you tick the box above. "}
        </>
      }
      action={
        others.length > 0 && (
          <div className="flex flex-wrap justify-center gap-2">
            {others.map(({ value, label }) => (
              <Button key={value} onClick={() => onShow(value)}>
                See {label} ({counts[value]})
              </Button>
            ))}
          </div>
        )
      }
    />
  );
}
