import {
  ActionRow,
  Badge,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DataTable,
  Field,
  Input,
  Select,
  TextLink,
  formatDate,
  type BadgeTone,
  type SortState,
  formatShowing,
  useDebouncedValue,
} from '@aptura/ui';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { AccessBoundary, watchAccess } from '../../access';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { defaultPay, PayFields, payFromJobs, payOf, type PayDraft } from './invite-panel';
import { AvailabilityBadge, type AvailabilitySummary } from './availability';
import { RoleSummary } from './role-summary';

const TIERS: Record<string, { label: string; tone: BadgeTone }> = {
  restaff_priority: { label: 'Re-staff priority', tone: 'success' },
  eligible: { label: 'Eligible', tone: 'info' },
  provisional: { label: 'Provisional', tone: 'neutral' },
  needs_review: { label: 'Needs review', tone: 'warning' },
};

const RESULT_TEXT: Record<string, string> = {
  sent: 'Email sent',
  already_sent: 'Already sent',
  already_invited: 'Already has an open invite',
  not_eligible: 'Not on the list now',
};

function TierBadge({ tier, linked = false }: { tier: string; linked?: boolean }) {
  return (
    <Badge tone={TIERS[tier]?.tone ?? 'neutral'}>
      {TIERS[tier]?.label ?? tier}
      {linked && <span aria-hidden="true"> ↗</span>}
    </Badge>
  );
}

/** Best first. The list hides `do_not_restaff`; "Not rated" sits after every tier. */
const TIER_ORDER = ['restaff_priority', 'eligible', 'provisional', 'needs_review'];
const tierRank = (tier: string | null) => {
  const rank = tier === null ? -1 : TIER_ORDER.indexOf(tier);
  return rank === -1 ? TIER_ORDER.length : rank;
};

export type Conditions = {
  /** Lowest tier to keep, or '' for any. */
  tier: string;
  includeUnrated: boolean;
  minProjects: string;
  minQuiz: string;
  minMatches: string;
};
export const noConditions: Conditions = {
  tier: '',
  includeUnrated: true,
  minProjects: '',
  minQuiz: '',
  minMatches: '',
};

type Candidate = {
  expertId: string;
  name: string;
  tier: string | null;
  completedStints: number;
  bestQuizScore: number | null;
  matchCount: number | null;
  lastActiveAt: Date | string;
  lastProjectName: string | null;
  /** Unavailable experts are left out by the server; outside their dates is still shown. */
  availability?: AvailabilitySummary;
};

const atLeast = (value: number | null, min: string) =>
  min.trim() === '' || !Number.isFinite(Number(min)) || (value ?? -Infinity) >= Number(min);

/** Keeps the people who meet every condition, then orders them by the chosen column. */
export function applyConditions<Row extends Candidate>(
  rows: readonly Row[],
  conditions: Conditions,
  sort: SortState | null,
): Row[] {
  const kept = rows.filter(
    (row) =>
      (row.tier === null
        ? conditions.includeUnrated
        : conditions.tier === '' || tierRank(row.tier) <= tierRank(conditions.tier)) &&
      atLeast(row.completedStints, conditions.minProjects) &&
      atLeast(row.bestQuizScore, conditions.minQuiz) &&
      (row.matchCount === null || atLeast(row.matchCount, conditions.minMatches)),
  );
  if (sort === null) return kept;
  const value = (row: Row): number | string => {
    switch (sort.columnId) {
      case 'pick':
        return row.name.toLowerCase();
      case 'tier':
        return tierRank(row.tier);
      case 'projects':
        return row.completedStints;
      case 'last':
        return (row.lastProjectName ?? '').toLowerCase();
      case 'away':
        return new Date(row.lastActiveAt).getTime();
      case 'quiz':
        return row.bestQuizScore ?? -1;
      case 'match':
        return row.matchCount ?? -1;
      default:
        return 0;
    }
  };
  const sign = sort.direction === 'asc' ? 1 : -1;
  return [...kept].sort((a, b) => {
    const left = value(a);
    const right = value(b);
    return left < right ? -sign : left > right ? sign : a.name.localeCompare(b.name);
  });
}

/** The reactivate call takes at most this many people, so bulk sends go in chunks. */
export const CHUNK = 20;

export function chunks<T>(items: readonly T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

/** One outreach per expert and project in 7 days, shared with the quality re-staff list. */
function contactedText(at: Date | string) {
  return `Already contacted on ${formatDate(at, { timeZone: 'UTC' })}`;
}

/** Experts who did well before and have been away. One action sends the reactivation email. */
export default function Page() {
  return (
    <AccessBoundary subject="past experts">
      <BringBack />
    </AccessBoundary>
  );
}

/** Who did the ID check, and whether it was a practice one (compliance C32). */
function idProviderLabel(provider: string | null) {
  if (provider === 'stripe_identity') return 'Stripe Identity';
  if (provider === 'fake' || !provider) return 'practice check (not real)';
  return provider.replaceAll('_', ' ');
}

function BringBack() {
  const { rpc, query, queryClient } = usePrivateApi();
  const cache = useQueryClient();
  const [projectId, setProjectId] = useState('');
  const [fromIds, setFromIds] = useState<Set<string>>(new Set());
  const [keyword, setKeyword] = useState('');
  const term = useDebouncedValue(keyword.trim());
  const [idOnly, setIdOnly] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [days, setDays] = useState('30');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  // Null until ops changes a field, so the chosen project's pay shows by default.
  const [draft, setDraft] = useState<PayDraft | null>(null);
  // One key per chunk of a send, so a retry never emails anyone twice.
  const keys = useRef<string[]>([]);
  const inactiveDays = Math.max(1, Math.min(3650, Math.floor(Number(days)) || 30));

  const projects = useQuery(
    query(['projects', 'opsList'], (api, signal) =>
      api.projects.opsList.query(undefined, { signal }),
    ),
  );
  const all = projects.data?.projects ?? [];
  const active = all.filter((project) => project.status === 'active');
  // Finished work first; a live project can still have people who finished a stint on it.
  const past = all
    .filter((project) => project.status !== 'draft' && project.id !== projectId)
    .sort(
      (a, b) =>
        Number(a.status === 'active') - Number(b.status === 'active') ||
        a.name.localeCompare(b.name),
    );
  const from = [...fromIds].filter((id) => past.some((project) => project.id === id)).sort();
  // 50 at a time, longest out of work first; "Load more" adds the next 50.
  const dormant = useInfiniteQuery({
    queryKey: ['projects', 'dormant', projectId, inactiveDays, from, term, idOnly],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      watchAccess(
        queryClient,
        rpc.projects.dormant.query(
          {
            inactiveDays,
            ...(projectId === '' ? {} : { projectId }),
            ...(from.length === 0 ? {} : { fromProjectIds: from }),
            ...(term === '' ? {} : { keyword: term }),
            ...(idOnly ? { identityVerified: true } : {}),
            ...(pageParam === undefined ? {} : { cursor: pageParam }),
          },
          { signal },
        ),
        signal,
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  // The same list without the ID filter, only to say how many the filter hides (compliance C31).
  const withoutIdFilter = useQuery({
    ...query(
      ['projects', 'dormant-unfiltered', projectId, inactiveDays, from, term],
      (api, signal) =>
        api.projects.dormant.query(
          {
            inactiveDays,
            ...(projectId === '' ? {} : { projectId }),
            ...(from.length === 0 ? {} : { fromProjectIds: from }),
            ...(term === '' ? {} : { keyword: term }),
          },
          { signal },
        ),
    ),
    enabled: idOnly,
  });
  // Both counts are the first page's total (capped server-side), so paging does not skew them.
  const shownTotal = dormant.data?.pages[0]?.total?.count;
  const allTotal = withoutIdFilter.data?.total?.count;
  const hiddenByIdFilter =
    idOnly && shownTotal !== undefined && allTotal !== undefined
      ? Math.max(0, allTotal - shownTotal)
      : 0;
  const report = useQuery(
    query(['projects', 'reactivation-report', projectId], (api, signal) =>
      api.projects.reactivationReport.query(projectId === '' ? {} : { projectId }, { signal }),
    ),
  );
  const chosen = useQuery({
    ...query(['projects', 'opsGet', projectId], (api, signal) =>
      api.projects.opsGet.query({ projectId }, { signal }),
    ),
    enabled: projectId !== '',
  });
  const projectPay = projectId === '' ? null : payFromJobs(chosen.data?.jobs ?? []);
  const pay = draft ?? projectPay ?? defaultPay;
  const [conditions, setConditions] = useState<Conditions>(noConditions);
  const [sort, setSort] = useState<SortState | null>(null);
  const everyone = dormant.data?.pages.flatMap((page) => page.experts) ?? [];
  const serverTotal = dormant.data?.pages[0]?.total ?? null;
  const experts = applyConditions(everyone, conditions, sort);
  const hidden = everyone.length - experts.length;
  // Only people still on screen can be emailed.
  const chosenIds = experts.map((row) => row.expertId).filter((id) => picked.has(id));
  const set = (change: Partial<Conditions>) => setConditions((now) => ({ ...now, ...change }));
  const names = new Map(experts.map((expert) => [expert.expertId, expert.name]));
  const selectable = experts.filter((row) => !row.pendingInvite && row.contactedAt === null);
  const contactedCount = experts.filter(
    (row) => !row.pendingInvite && row.contactedAt !== null,
  ).length;
  const invitedCount = experts.filter((row) => row.pendingInvite).length;
  const allPicked = selectable.length > 0 && selectable.every((row) => picked.has(row.expertId));

  const send = useMutation({
    mutationFn: async () => {
      const amount = payOf(pay);
      if (amount === null) throw new Error('Enter the rate as a number.');
      const batches = chunks(chosenIds);
      while (keys.current.length < batches.length) keys.current.push(crypto.randomUUID());
      const outcomes = [];
      setProgress({ done: 0, total: chosenIds.length });
      for (const [index, batch] of batches.entries()) {
        const result = await watchAccess(
          queryClient,
          rpc.projects.reactivate.mutate({
            projectId,
            expertIds: batch,
            pay: amount,
            inactiveDays,
            idempotencyKey: keys.current[index]!,
          }),
        );
        outcomes.push(...result.outcomes);
        setProgress({
          done: Math.min(chosenIds.length, (index + 1) * CHUNK),
          total: chosenIds.length,
        });
      }
      return { outcomes };
    },
    onSuccess: () => {
      keys.current = [];
      setPicked(new Set());
      void cache.invalidateQueries({ queryKey: ['projects'] });
    },
    onSettled: () => setProgress(null),
  });

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <p className="text-ink-muted">
        People who finished work with us, have not been on a project for a while, and were not
        removed. Choose a project to see who matches it.
      </p>
      <Card>
        <h2 className="font-heading text-xl">Bring them back from</h2>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <fieldset className="min-w-0">
            <legend className="text-sm font-medium">Past projects</legend>
            <p className="text-sm text-ink-muted">
              {from.length === 0
                ? 'Any project. Tick one or more to narrow.'
                : `${from.length} chosen`}
            </p>
            <div className="mt-2 flex max-h-48 flex-col gap-2 overflow-y-auto rounded-md border border-line p-3">
              {past.length === 0 ? (
                <p className="text-sm text-ink-muted">No past projects yet.</p>
              ) : (
                past.map((project) => (
                  <Checkbox
                    key={project.id}
                    label={project.name}
                    checked={fromIds.has(project.id)}
                    onCheckedChange={(on) => {
                      setPicked(new Set());
                      setFromIds((current) => {
                        const next = new Set(current);
                        if (on) next.add(project.id);
                        else next.delete(project.id);
                        return next;
                      });
                    }}
                  />
                ))
              )}
            </div>
          </fieldset>
          <div className="flex min-w-0 flex-col gap-4">
            <Field label="Keyword" hint="Searches skills, fields, names and past project names.">
              <Input
                type="search"
                value={keyword}
                placeholder="For example oncology"
                onChange={(e) => {
                  setKeyword(e.target.value);
                  setPicked(new Set());
                }}
              />
            </Field>
            <Checkbox
              label="ID check still valid (needed before an offer)"
              hint={
                idOnly && hiddenByIdFilter > 0
                  ? `${hiddenByIdFilter} more ${hiddenByIdFilter === 1 ? 'expert has' : 'experts have'} no valid ID check and ${hiddenByIdFilter === 1 ? 'is' : 'are'} hidden. You can still invite them; they check their ID before an offer.`
                  : 'Experts without one can still be invited. They check their ID before an offer.'
              }
              checked={idOnly}
              onCheckedChange={(on) => {
                setIdOnly(on);
                setPicked(new Set());
              }}
            />
          </div>
        </div>
      </Card>
      <Card>
        <h2 className="font-heading text-xl">Bring them back to</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field label="Bring them back to">
            <Select
              value={projectId}
              placeholder="Choose an active project"
              options={active.map((project) => ({ value: project.id, label: project.name }))}
              onChange={(e) => {
                setProjectId(e.target.value);
                setPicked(new Set());
                setDraft(null);
              }}
            />
          </Field>
          <Field label="Away for at least (days)">
            <Input inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
          </Field>
        </div>
      </Card>
      <Card>
        <h2 className="font-heading text-xl">Who to show</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Quality at least">
            <Select
              value={conditions.tier}
              options={[
                { value: '', label: 'Any tier' },
                ...TIER_ORDER.map((tier, index) => {
                  const label = TIERS[tier]?.label ?? tier;
                  return { value: tier, label: index === 0 ? label : `${label} or better` };
                }),
              ]}
              onChange={(e) => set({ tier: e.target.value })}
            />
          </Field>
          <Field label="Projects done, at least">
            <Input
              inputMode="numeric"
              value={conditions.minProjects}
              placeholder="Any"
              onChange={(e) => set({ minProjects: e.target.value })}
            />
          </Field>
          <Field label="Best quiz, at least">
            <Input
              inputMode="numeric"
              value={conditions.minQuiz}
              placeholder="Any"
              onChange={(e) => set({ minQuiz: e.target.value })}
            />
          </Field>
          <Field
            label="Skill matches, at least"
            hint={projectId === '' ? 'Choose a project first.' : undefined}
          >
            <Input
              inputMode="numeric"
              value={conditions.minMatches}
              placeholder="Any"
              disabled={projectId === ''}
              onChange={(e) => set({ minMatches: e.target.value })}
            />
          </Field>
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <Checkbox
            label="Include people with no quality review yet"
            checked={conditions.includeUnrated}
            onCheckedChange={(on) => set({ includeUnrated: on })}
          />
          <p role="status" className="text-sm text-ink-muted">
            {formatShowing(experts.length, serverTotal ?? { count: everyone.length, exact: true })}
            {serverTotal !== null &&
              experts.length !== everyone.length &&
              ` (${everyone.length} loaded)`}
            {projectId !== '' && selectable.length > 0 && (
              <>
                {' · '}
                <button
                  type="button"
                  className="underline underline-offset-2 hover:text-ink"
                  onClick={() =>
                    setPicked(
                      allPicked ? new Set() : new Set(selectable.map((row) => row.expertId)),
                    )
                  }
                >
                  {allPicked ? 'Clear selection' : `Select all ${selectable.length} matching`}
                </button>
              </>
            )}
            {hidden > 0 && (
              <>
                {' · '}
                <button
                  type="button"
                  className="underline underline-offset-2 hover:text-ink"
                  onClick={() => setConditions(noConditions)}
                >
                  Clear conditions
                </button>
              </>
            )}
          </p>
        </div>
      </Card>
      <DataTable
        label="Past experts"
        rows={experts}
        sort={sort}
        onSortChange={setSort}
        status={
          dormant.isError && everyone.length === 0
            ? 'error'
            : dormant.isPending
              ? 'loading'
              : 'ready'
        }
        error={{
          message: describeProblem(dormant.error).message,
          onRetry: () => dormant.refetch(),
        }}
        loadMore={{
          hasMore: dormant.hasNextPage,
          loading: dormant.isFetchingNextPage,
          onLoadMore: () => void dormant.fetchNextPage(),
          summary: formatShowing(everyone.length, serverTotal),
          label: 'Load more past experts',
          ...(dormant.isFetchNextPageError
            ? { error: describeProblem(dormant.error).message }
            : {}),
        }}
        empty={
          everyone.length > 0
            ? { title: 'Nobody meets these conditions.', description: 'Loosen or clear them.' }
            : { title: 'Nobody has been away that long.' }
        }
        getRowId={(row) => row.expertId}
        getRowLabel={(row) => row.name}
        columns={[
          {
            // One column: the checkbox sits beside the name, so the name isn't shown twice.
            id: 'pick',
            header: 'Expert',
            sortable: true,
            cell: (row) => (
              <Checkbox
                className="items-center"
                aria-label={`Choose ${row.name}`}
                label={
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{row.name}</span>
                    {row.idVerified && (
                      <Badge tone="success">ID checked: {idProviderLabel(row.idProvider)}</Badge>
                    )}
                  </span>
                }
                disabled={projectId === '' || row.pendingInvite || row.contactedAt !== null}
                checked={picked.has(row.expertId)}
                onCheckedChange={(on) =>
                  setPicked((current) => {
                    const next = new Set(current);
                    if (on) next.add(row.expertId);
                    else next.delete(row.expertId);
                    return next;
                  })
                }
              />
            ),
          },
          {
            id: 'tier',
            header: 'Quality',
            sortable: true,
            cell: (row) =>
              row.tier === null ? (
                'Not rated'
              ) : row.qualityReviewId === null ? (
                <TierBadge tier={row.tier} />
              ) : (
                <TextLink
                  href={`/quality/reviews/${row.qualityReviewId}`}
                  aria-label={`${TIERS[row.tier]?.label ?? row.tier}: open ${row.name}'s quality review`}
                  className="rounded-full no-underline hover:opacity-80"
                >
                  <TierBadge tier={row.tier} linked />
                </TextLink>
              ),
          },
          {
            id: 'projects',
            header: 'Projects done',
            align: 'right',
            sortable: true,
            cell: (row) => row.completedStints,
          },
          {
            id: 'last',
            header: 'Last project',
            sortable: true,
            cell: (row) => row.lastProjectName ?? 'None',
          },
          {
            id: 'away',
            header: 'Last active',
            sortable: true,
            cell: (row) => formatDate(row.lastActiveAt, { timeZone: 'UTC' }),
          },
          {
            id: 'availability',
            header: 'Availability',
            cell: (row) =>
              row.availability === undefined ? (
                ''
              ) : (
                <AvailabilityBadge availability={row.availability} />
              ),
          },
          {
            id: 'quiz',
            header: 'Best quiz',
            sortable: true,
            align: 'right',
            cell: (row) => (row.bestQuizScore === null ? 'None' : Math.round(row.bestQuizScore)),
          },
          {
            id: 'match',
            header: 'Matches project',
            sortable: true,
            align: 'right',
            cell: (row) =>
              row.matchCount === null
                ? ''
                : row.pendingInvite
                  ? 'Invited'
                  : row.contactedAt !== null
                    ? contactedText(row.contactedAt)
                    : row.matchCount,
          },
        ]}
      />
      <Card>
        <h2 className="font-heading text-xl">Send the email</h2>
        <div className="mt-4 flex flex-col gap-4">
          {projectId !== '' && chosen.isSuccess && projectPay === null && (
            <p className="text-sm text-ink-muted">
              This project&apos;s jobs don&apos;t list pay, so enter it here.
            </p>
          )}
          <PayFields pay={pay} onChange={setDraft} from={projectPay} />
          {chosen.data !== undefined && projectId !== '' && (
            <RoleSummary
              note="What the email tells them about the work, under a thank-you for their last project."
              role={{
                projectName: chosen.data.project.name,
                roleTitle: (
                  chosen.data.jobs.find((job) => job.status === 'published') ?? chosen.data.jobs[0]
                )?.title,
                description: chosen.data.project.description,
                domains: chosen.data.project.requiredDomains,
                startsOn: chosen.data.project.startsOn,
                endsOn: chosen.data.project.endsOn,
                pay: payOf(pay),
              }}
            />
          )}
          {send.isError && (
            <p role="alert" className="font-medium text-danger">
              {send.error instanceof Error && !('data' in send.error)
                ? send.error.message
                : describeProblem(send.error).message}
            </p>
          )}
          {send.data && (
            <ul role="status" className="list-none p-0">
              {send.data.outcomes.map((outcome) => (
                <li key={outcome.expertId}>
                  {names.get(outcome.expertId) ?? 'Expert'}:{' '}
                  {outcome.result === 'already_contacted'
                    ? contactedText(outcome.contactedAt)
                    : (RESULT_TEXT[outcome.result] ?? outcome.result)}
                </li>
              ))}
            </ul>
          )}
          {progress !== null && (
            <p role="status" className="text-sm text-ink-muted">
              {`Sending ${progress.done} of ${progress.total}…`}
            </p>
          )}
          <ActionRow>
            <Button
              variant="primary"
              disabled={projectId === '' || chosenIds.length === 0}
              loading={send.isPending}
              loadingLabel="Sending…"
              onClick={() => setConfirming(true)}
            >
              {`Send bring-back email${chosenIds.length > 1 ? `s (${chosenIds.length})` : ''}`}
            </Button>
            {draft !== null && projectPay !== null && (
              <Button variant="ghost" onClick={() => setDraft(null)}>
                Use the project&apos;s pay
              </Button>
            )}
          </ActionRow>
          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={`Email ${chosenIds.length} ${chosenIds.length === 1 ? 'person' : 'people'}?`}
            description={
              <span data-testid="send-preview">
                {`${chosenIds.length} will get the bring-back email`}
                {chosenIds.length > CHUNK ? `, sent in ${chunks(chosenIds).length} batches` : ''}
                {'. '}
                {contactedCount + invitedCount > 0
                  ? `Skipped: ${contactedCount} contacted about this project in the last 7 days, ${invitedCount} with an open invite.`
                  : 'Nobody on the list was contacted about this project in the last 7 days.'}
              </span>
            }
            confirmLabel="Send"
            onConfirm={() => send.mutateAsync().catch(() => undefined)}
          />
        </div>
      </Card>
      <Card>
        <h2 className="font-heading text-xl">What happened</h2>
        <dl className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
          {[
            ['Sent', report.data?.sent],
            ['Opened the link', report.data?.opened],
            ['Accepted', report.data?.accepted],
            ['Applied again', report.data?.reApplied],
          ].map(([label, value]) => (
            <div key={String(label)}>
              <dt className="text-[0.8125rem] text-ink-muted">{label}</dt>
              <dd className="text-2xl font-semibold tabular-nums">{value ?? '–'}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </div>
  );
}
