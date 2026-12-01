import { Button, CardSkeleton, Checkbox, EmptyState, Loading, Tabs, TextLink } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { usePrivateApi } from '../../router';
import { MatchRowCard } from './match-row';
import { RulesDialog } from './rules-dialog';
import { summarise } from './rules-draft';
import { StaffingChecking, StaffingStatus, StaffingUnavailable } from './staffing-status';
import type { MatchGroup } from './talent-types';
import { failureReason, isUuid, LoadProblem, plural, when } from './talent-support';

const PAGE_SIZE = 20;

const GROUPS: readonly { value: MatchGroup; label: string }[] = [
  { value: 'ranked', label: 'Ranked' },
  { value: 'needs_checking', label: 'Needs checking' },
  { value: 'excluded', label: 'Not available for this project' },
];

/** Where a person can look at everyone for this project, not only ranked people. */
const staffingPath = (projectId: string) => `/projects/${projectId}/staffing`;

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
  return <Ranking key={projectId} projectId={projectId} currentPath={currentPath} />;
}

function Ranking({ projectId, currentPath }: { projectId: string; currentPath: string }) {
  const scope = usePrivateApi();
  const [group, setGroup] = useState<MatchGroup>('ranked');
  const [includePipeline, setIncludePipeline] = useState(false);
  // One entry per page we have visited. The last one is the page on show.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  // Refreshing changes this, which asks for a brand new page 1.
  const [generation, setGeneration] = useState(0);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const cursor = cursors.at(-1);

  const matches = useQuery({
    ...scope.query(
      ['talent', 'matches', projectId, group, includePipeline, cursor ?? null, generation],
      (rpc, signal) =>
        rpc.matching.list.query(
          { projectId, group, includePipeline, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
          { signal },
        ),
    ),
    ...FRESH,
  });
  // Never show people from an earlier answer next to an error.
  const page = matches.isError ? undefined : matches.data;
  const reason = matches.isError ? failureReason(matches.error) : undefined;

  const rules = useQuery({
    ...scope.query(['talent', 'rules', projectId, generation], (rpc, signal) =>
      rpc.matching.getRules.query({ projectId }, { signal }),
    ),
    ...FRESH,
  });
  const savedRules = rules.isError ? undefined : rules.data;
  const isUnsupported =
    reason === 'unsupported_rule' ||
    (rules.isError && failureReason(rules.error) === 'unsupported_rule');

  // Remember the counts and project name from the last page of this view, so the tabs do not
  // go blank while another tab loads.
  const view = `${String(includePipeline)}:${generation}`;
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

  // Staffing is checked live for the people on show, and decided by that answer alone.
  const rows = page?.rows ?? [];
  const ids = rows.map((row) => row.expertId);
  const staffing = useQuery({
    ...scope.query(
      ['talent', 'staffing', projectId, generation, [...ids].sort().join(',')],
      (rpc, signal) => rpc.matching.checkStaffing.query({ projectId, expertIds: ids }, { signal }),
    ),
    gcTime: 0,
    enabled: ids.length > 0,
  });
  function staffingFor(expertId: string) {
    if (staffing.isPending) return <StaffingChecking />;
    const found = Array.isArray(staffing.data)
      ? staffing.data.find((item) => item.expertId.toLowerCase() === expertId.toLowerCase())
      : undefined;
    if (staffing.isError || !found) {
      return <StaffingUnavailable onRetry={() => staffing.refetch()} />;
    }
    return (
      <StaffingStatus check={found} currentPath={currentPath} onRetry={() => staffing.refetch()} />
    );
  }

  // After moving page or refreshing, focus the results once they've loaded.
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  const isLoading = matches.isPending;
  useEffect(() => {
    if (!moved.current || isLoading) return;
    moved.current = false;
    heading.current?.focus();
  }, [cursor, generation, isLoading]);

  function refresh(message: string | null = null) {
    moved.current = true;
    setNotice(message);
    setCursors([undefined]);
    setGeneration((value) => value + 1);
  }
  function changeGroup(next: MatchGroup) {
    setGroup(next);
    setCursors([undefined]);
  }
  function changePipeline(next: boolean) {
    setIncludePipeline(next);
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
          projectId={projectId}
          currentPath={currentPath}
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
              <MatchRowCard key={row.expertId} row={row} staffing={staffingFor(row.expertId)} />
            ))}
          </ul>
          <nav aria-label="More people" className="flex flex-wrap items-center gap-2">
            <Button
              aria-disabled={cursors.length === 1 || undefined}
              onClick={() => {
                if (cursors.length === 1) return;
                moved.current = true;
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
            className="text-xl font-semibold wrap-anywhere"
          >
            {projectName ? `Matches: ${projectName}` : 'Matches'}
          </h2>
          {page && <p className="text-ink-muted">As of {when(page.asOf)}.</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {!isUnsupported && <Button onClick={() => setRulesOpen(true)}>Edit rules</Button>}
          <Button onClick={() => refresh()}>Refresh</Button>
        </div>
      </div>

      <p className="text-ink-muted">
        This list helps ops decide who to look at first. It doesn't decide anything. It uses the
        skills and fields experts add, which Aptura hasn't checked, and past results and projects.
        It doesn't use CVs. Scores only compare people on this project, so don't compare them with
        scores on another project.
      </p>

      <div role="status">
        {notice && <p className="rounded-md bg-info-tint p-3 text-info-ink">{notice}</p>}
      </div>

      {savedRules && (
        <section aria-label="Rules in use" className="rounded-md border border-line p-3">
          <h3 className="font-semibold">Rules in use</h3>
          <p className="text-sm text-ink-muted">
            {savedRules.source === 'saved'
              ? 'Saved for this project.'
              : "No rules are saved, so these come from the project's own skills and fields."}
          </p>
          <ul className="mt-1 list-disc pl-5">
            {summarise(savedRules.items).map((line) => (
              <li key={line} className="wrap-anywhere">
                {line}
              </li>
            ))}
          </ul>
          {savedRules.ignored > 0 && (
            <p className="mt-2 rounded-md bg-warning-tint p-2 text-warning-ink">
              Some of this project's tags weren't used ({savedRules.ignored}), because they aren't
              on our list of skills and fields.
            </p>
          )}
        </section>
      )}
      {rules.isError && !isUnsupported && (
        <div role="alert" className="rounded-md bg-warning-tint p-3 text-warning-ink">
          <p>
            We couldn't load this project's rules, so we can't show them or say if any project tags
            weren't used.
          </p>
          <Button className="mt-2" size="sm" onClick={() => rules.refetch()}>
            Load the rules
          </Button>
        </div>
      )}

      <Checkbox
        label="Include people who haven't finished onboarding"
        checked={includePipeline}
        onCheckedChange={changePipeline}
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
          setRulesOpen(false);
          refresh('Rules saved. The list and the rules below are up to date.');
        }}
      />
    </section>
  );
}

function NoRows({
  group,
  counts,
  includePipeline,
  projectId,
  currentPath,
  onShow,
}: {
  group: MatchGroup;
  counts: Record<MatchGroup, number>;
  includePipeline: boolean;
  projectId: string;
  currentPath: string;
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
  const staffing = staffingPath(projectId);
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
            "People who haven't finished onboarding aren't included unless you tick the box above. "}
        </>
      }
      action={
        <div className="flex flex-wrap justify-center gap-2">
          {others.map(({ value, label }) => (
            <Button key={value} onClick={() => onShow(value)}>
              See {label} ({counts[value]})
            </Button>
          ))}
          {currentPath === staffing ? (
            <p className="self-center text-ink-muted">You're on the project's staffing page.</p>
          ) : (
            <TextLink className="self-center" href={staffing}>
              Open the project's staffing page
            </TextLink>
          )}
        </div>
      }
    />
  );
}
