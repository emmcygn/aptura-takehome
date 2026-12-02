import {
  Badge,
  Button,
  Card,
  Checkbox,
  DataTable,
  Field,
  Input,
  Select,
  TextLink,
  formatDate,
  type BadgeTone,
  type SortState,
} from '@aptura/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { AccessBoundary, watchAccess } from '../../access';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { defaultPay, PayFields, payFromJobs, payOf, type PayDraft } from './invite-panel';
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

function BringBack() {
  const { rpc, query, queryClient } = usePrivateApi();
  const cache = useQueryClient();
  const [projectId, setProjectId] = useState('');
  const [days, setDays] = useState('30');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  // Null until ops changes a field, so the chosen project's pay shows by default.
  const [draft, setDraft] = useState<PayDraft | null>(null);
  const key = useRef(crypto.randomUUID());
  const inactiveDays = Math.max(1, Math.min(3650, Math.floor(Number(days)) || 30));

  const projects = useQuery(
    query(['projects', 'opsList'], (api, signal) =>
      api.projects.opsList.query(undefined, { signal }),
    ),
  );
  const active = (projects.data?.projects ?? []).filter((project) => project.status === 'active');
  const dormant = useQuery(
    query(['projects', 'dormant', projectId, inactiveDays], (api, signal) =>
      api.projects.dormant.query(
        { inactiveDays, ...(projectId === '' ? {} : { projectId }) },
        { signal },
      ),
    ),
  );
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
  const everyone = dormant.data?.experts ?? [];
  const experts = applyConditions(everyone, conditions, sort);
  const hidden = everyone.length - experts.length;
  // Only people still on screen can be emailed.
  const chosenIds = experts.map((row) => row.expertId).filter((id) => picked.has(id));
  const set = (change: Partial<Conditions>) => setConditions((now) => ({ ...now, ...change }));
  const names = new Map(experts.map((expert) => [expert.expertId, expert.name]));

  const send = useMutation({
    mutationFn: async () => {
      const amount = payOf(pay);
      if (amount === null) throw new Error('Enter the rate as a number.');
      return watchAccess(
        queryClient,
        rpc.projects.reactivate.mutate({
          projectId,
          expertIds: chosenIds,
          pay: amount,
          inactiveDays,
          idempotencyKey: key.current,
        }),
      );
    },
    onSuccess: () => {
      key.current = crypto.randomUUID();
      setPicked(new Set());
      void cache.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <p className="text-ink-muted">
        People who finished work with us, have not been on a project for a while, and were not
        removed. Choose a project to see who matches it.
      </p>
      <Card>
        <div className="grid gap-4 sm:grid-cols-2">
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
            {`Showing ${experts.length} of ${everyone.length}`}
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
        status={dormant.isError ? 'error' : dormant.isPending ? 'loading' : 'ready'}
        error={{
          message: describeProblem(dormant.error).message,
          onRetry: () => dormant.refetch(),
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
                label={<span className="font-medium">{row.name}</span>}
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
          {draft !== null && projectPay !== null && (
            <div>
              <Button variant="ghost" onClick={() => setDraft(null)}>
                Use the project&apos;s pay
              </Button>
            </div>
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
          <div>
            <Button
              variant="primary"
              disabled={projectId === '' || chosenIds.length === 0}
              loading={send.isPending}
              loadingLabel="Sending…"
              onClick={() => send.mutate()}
            >
              {`Send bring-back email${chosenIds.length > 1 ? `s (${chosenIds.length})` : ''}`}
            </Button>
          </div>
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
