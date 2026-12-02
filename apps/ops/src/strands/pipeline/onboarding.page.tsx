import {
  Badge,
  Button,
  ButtonLink,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Loading,
  CardSkeleton,
  Select,
} from '@aptura/ui';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { AccessBoundary, watchAccess } from '../../access';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';

type Board = Awaited<ReturnType<ApiScope['rpc']['onboarding']['stuckBoard']['query']>>;
type Row = Board['rows'][number];
type Stage = keyof Board['counts'];

const STAGES: { stage: Stage; label: string; hint: string }[] = [
  { stage: 'applied', label: 'Applied', hint: 'Started or submitted, not yet in a test' },
  { stage: 'assessment', label: 'Assessment', hint: 'Taking or waiting on a test' },
  { stage: 'identity', label: 'Identity', hint: 'Accepted the offer, identity check open' },
  { stage: 'offer', label: 'Offer', hint: 'Passed, offer not sent, unanswered or declined' },
  { stage: 'contract', label: 'Contract', hint: 'Identity done, agreement not signed' },
  { stage: 'ready', label: 'Ready', hint: 'Onboarded, not on a project' },
  { stage: 'staffed', label: 'Staffed', hint: 'On a project' },
];

const ALL = 'all';

/** Who has stopped moving through the pipeline, why, and what to do about it. */
export default function Page() {
  return (
    <AccessBoundary subject="the stuck board">
      <Stuck />
    </AccessBoundary>
  );
}

function Stuck() {
  const { query } = usePrivateApi();
  const [projectId, setProjectId] = useState(ALL);
  const [stage, setStage] = useState<Stage | typeof ALL>(ALL);
  const [days, setDays] = useState('');
  const minDays = days.trim() === '' ? undefined : Math.max(0, Math.floor(Number(days)) || 0);

  const board = useQuery({
    ...query(['pipeline', 'stuck', projectId, stage, minDays ?? null], (api, signal) =>
      api.onboarding.stuckBoard.query(
        {
          ...(projectId === ALL ? {} : { projectId }),
          ...(stage === ALL ? {} : { stage }),
          ...(minDays === undefined ? {} : { minDays }),
        },
        { signal },
      ),
    ),
    placeholderData: keepPreviousData,
  });
  // Keep the last good board on screen while a filter is loading, so the counts do not flicker.
  const data = board.data;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <p className="text-ink-muted">
        Everyone still moving through the pipeline, longest wait first. Each row says what is
        holding it up and gives you the next step.
      </p>

      <nav aria-label="Stages" className="flex flex-wrap gap-2">
        <Button
          variant={stage === ALL ? 'primary' : 'secondary'}
          aria-pressed={stage === ALL}
          onClick={() => setStage(ALL)}
        >
          All stages
        </Button>
        {STAGES.map(({ stage: key, label, hint }) => (
          <Button
            key={key}
            title={hint}
            variant={stage === key ? 'primary' : 'secondary'}
            aria-pressed={stage === key}
            onClick={() => setStage(key)}
          >
            {label}{' '}
            <span aria-label={`${data?.counts[key] ?? 0} stuck`}>{data?.counts[key] ?? '–'}</span>
          </Button>
        ))}
      </nav>

      <Card>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Project">
            <Select
              value={projectId}
              options={[
                { value: ALL, label: 'All projects' },
                ...(data?.projects ?? []).map((p) => ({ value: p.id, label: p.name })),
              ]}
              onChange={(e) => setProjectId(e.target.value)}
            />
          </Field>
          <Field label="Stuck for more than (days)">
            <Input
              inputMode="numeric"
              placeholder="Any time"
              value={days}
              onChange={(e) => setDays(e.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
            />
          </Field>
        </div>
      </Card>

      {data === undefined ? (
        board.isError ? (
          <ErrorState
            title="Could not load the board"
            message={describeProblem(board.error).message}
            onRetry={() => board.refetch()}
          />
        ) : (
          <Loading label="Loading the board…">
            <CardSkeleton />
          </Loading>
        )
      ) : (
        <Groups board={data} stage={stage} />
      )}
    </div>
  );
}

function Groups({ board, stage }: { board: Board; stage: Stage | typeof ALL }) {
  const shown = STAGES.filter((s) => stage === ALL || s.stage === stage);
  if (board.rows.length === 0) {
    return (
      <EmptyState
        title="Nobody is stuck here."
        description="Try a different stage, project or number of days."
        titleAs="p"
      />
    );
  }
  return (
    <div className="flex flex-col gap-8">
      {board.truncated && (
        <p role="status">
          Showing the 1,000 who have waited longest. Narrow the filters to see more.
        </p>
      )}
      {shown.map(({ stage: key, label }) => {
        const rows = board.rows.filter((row) => row.stage === key);
        if (rows.length === 0) return null;
        return (
          <section key={key} aria-labelledby={`stage-${key}`} className="flex flex-col gap-3">
            <h2 id={`stage-${key}`} className="text-lg font-semibold">
              {label} <span className="text-ink-muted">({rows.length})</span>
            </h2>
            <ul
              role="list"
              className="flex flex-col divide-y divide-line-soft rounded-xl border border-line"
            >
              {rows.map((row) => (
                <li key={row.applicationId}>
                  <StuckRow row={row} />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function StuckRow({ row }: { row: Row }) {
  const { rpc, queryClient } = usePrivateApi();
  const cache = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // A second click while the first is running must not send a second request.
  const busy = useRef(false);

  const nudge = useMutation({
    mutationFn: () =>
      watchAccess(
        queryClient,
        rpc.onboarding.nudgeExpert.mutate({ applicationId: row.applicationId }),
      ),
    onSuccess: (result) =>
      setNotice(
        result.status === 'queued'
          ? `Reminder emailed to ${result.sentTo}.`
          : `${result.sentTo} was already reminded today.`,
      ),
    onSettled: () => {
      busy.current = false;
    },
  });

  const first = row.actions[0];
  const days = row.daysInStage;

  return (
    <div className="flex flex-col gap-3 px-cell-x py-cell-y">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="wrap-anywhere">
            <strong>{row.expertName}</strong>
            <span className="text-ink-muted">
              {' '}
              · {row.jobTitle}
              {row.projectName === null ? ' · Talent pool' : ` · ${row.projectName}`}
            </span>
          </p>
          <p className="wrap-anywhere">{row.reason}</p>
        </div>
        <Badge tone={days >= 7 ? 'warning' : days >= 3 ? 'info' : 'neutral'}>
          {days === 1 ? '1 day in stage' : `${days} days in stage`}
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {row.actions.map((action) => {
          const primary = action === first;
          switch (action.kind) {
            case 'nudge':
              return (
                <Button
                  key="nudge"
                  size="sm"
                  variant={primary ? 'primary' : 'secondary'}
                  aria-label={`${action.label}: ${row.expertName}`}
                  disabled={nudge.isPending}
                  onClick={() => {
                    if (busy.current) return;
                    busy.current = true;
                    nudge.mutate();
                  }}
                >
                  {action.label}
                </Button>
              );
            case 'move_back':
              return (
                <Button
                  key="move_back"
                  size="sm"
                  variant="ghost"
                  aria-label={`${action.label}: ${row.expertName}`}
                  onClick={() => setConfirming(true)}
                >
                  {action.label}
                </Button>
              );
            default:
              return (
                <ButtonLink
                  key={action.kind}
                  size="sm"
                  variant={primary ? 'primary' : 'secondary'}
                  aria-label={`${action.label}: ${row.expertName}`}
                  href={action.href}
                >
                  {action.label}
                </ButtonLink>
              );
          }
        })}
      </div>
      {notice !== null && <p role="status">{notice}</p>}
      {nudge.isError && (
        <p role="alert">Could not send the reminder. {describeProblem(nudge.error).message}</p>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Move ${row.expertName} back a stage?`}
        description="This is for the local demo only. It undoes the last step of this application, the same as demo:reset --back 1. Real data is never changed this way."
        confirmLabel="Move back"
        tone="danger"
        onConfirm={async () => {
          const result = await watchAccess(
            queryClient,
            rpc.onboarding.moveBackOneStage.mutate({
              applicationId: row.applicationId,
              confirm: true,
            }),
          );
          setNotice(`Moved back. ${result.lines[0] ?? ''}`.trim());
          await cache.invalidateQueries({ queryKey: ['pipeline', 'stuck'] });
        }}
        getErrorMessage={(error) => describeProblem(error).message}
      />
    </div>
  );
}
