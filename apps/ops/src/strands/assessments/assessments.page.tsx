import {
  Badge,
  Button,
  ButtonLink,
  Card,
  CardSkeleton,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Loading,
  Select,
} from '@aptura/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { AccessBoundary, watchAccess } from '../../access';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';

type Library = Awaited<ReturnType<ApiScope['rpc']['assessments']['library']['list']['query']>>;
type Item = Library['items'][number];
type Target = Library['targets'][number];

const KIND_LABELS: Record<string, string> = {
  quiz: 'Quiz',
  written: 'Written',
  video_interview: 'Interview',
};

const KEY = ['pipeline', 'assessments'] as const;

/** Every assessment and quiz, how it is used, and what ops can do with it. */
export default function Page() {
  return (
    <AccessBoundary subject="the assessment library">
      <Library />
    </AccessBoundary>
  );
}

function Library() {
  const { query } = usePrivateApi();
  const library = useQuery(
    query([...KEY, 'list'], (api, signal) =>
      api.assessments.library.list.query(undefined, { signal }),
    ),
  );

  if (library.isPending) {
    return (
      <Loading label="Loading the library…">
        <CardSkeleton />
      </Loading>
    );
  }
  if (library.isError) {
    return (
      <ErrorState
        title="Could not load the library"
        message={describeProblem(library.error).message}
        onRetry={() => library.refetch()}
      />
    );
  }
  const { items, targets } = library.data;
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <p className="text-ink-muted">
        Every quiz and assessment in one place: the defaults and each quiz built for a job. Reuse a
        quiz on another job, including an always-open talent-pool job, or archive one so no new job
        can take it. Answers never show here.
      </p>
      {items.length === 0 ? (
        <EmptyState
          title="There are no assessments yet."
          description="Build a quiz from any job and it will show up here."
          titleAs="p"
        />
      ) : (
        <ul role="list" className="flex flex-col gap-4">
          {items.map((item) => (
            <li key={item.assessmentId}>
              <AssessmentCard item={item} targets={targets} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const STATUS_TONES = { active: 'success', draft: 'neutral', archived: 'warning' } as const;

function AssessmentCard({ item, targets }: { item: Item; targets: readonly Target[] }) {
  const { rpc, queryClient } = usePrivateApi();
  const [jobId, setJobId] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const busy = useRef(false);
  const taken = new Set(item.jobs.map((job) => job.id));
  const options = targets.filter((target) => !taken.has(target.id));

  const reuse = useMutation({
    mutationFn: () =>
      watchAccess(
        queryClient,
        rpc.assessments.library.reuse.mutate({ assessmentId: item.assessmentId, jobId }),
      ),
    onSuccess: async (result) => {
      const job = targets.find((target) => target.id === jobId);
      setNotice(
        result.changed
          ? `Added to ${job?.title ?? 'the job'}. Experts take this same quiz.`
          : 'That job already has this quiz.',
      );
      setJobId('');
      await queryClient.invalidateQueries({ queryKey: KEY });
    },
    onSettled: () => {
      busy.current = false;
    },
  });

  const published = item.versions.filter((version) => version.published);
  const latest = published.at(-1);
  const hasDraft = item.versions.some((version) => !version.published);

  return (
    <Card>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-heading wrap-anywhere text-[1.25rem] leading-tight">
              {item.title}
            </h2>
            <p className="mt-1 flex flex-wrap items-center gap-2 text-ink-muted">
              <Badge tone="neutral">{KIND_LABELS[item.kind] ?? item.kind}</Badge>
              <Badge tone={STATUS_TONES[item.status as keyof typeof STATUS_TONES] ?? 'neutral'}>
                {item.status === 'active'
                  ? 'Active'
                  : item.status === 'archived'
                    ? 'Archived'
                    : 'Draft'}
              </Badge>
              <span>{item.source === 'job_quiz' ? 'Built for a job' : 'Default'}</span>
              <span>{item.domains.length === 0 ? 'No domain yet' : item.domains.join(', ')}</span>
            </p>
          </div>
          {item.ownerJobId !== null && (
            <ButtonLink href={`/jobs/${item.ownerJobId}/quiz`} size="sm" variant="secondary">
              Open in the quiz builder
            </ButtonLink>
          )}
        </div>

        <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Questions" value={item.questionCount === null ? '–' : item.questionCount} />
          <Stat label="Pass mark" value={item.passMark === null ? '–' : `${item.passMark}%`} />
          <Stat
            label="Versions"
            value={
              item.versions.length === 0
                ? '–'
                : `${latest === undefined ? 'None published' : `v${latest.version}`}${
                    hasDraft ? ' + draft' : ''
                  } (${item.versions.length})`
            }
          />
          <Stat
            label="Attempts"
            value={
              item.passRate === null
                ? `${item.attempts}`
                : `${item.attempts} · ${item.passRate}% pass`
            }
          />
        </dl>

        <div>
          <p className="font-medium">
            Used by {item.jobs.length === 1 ? '1 job' : `${item.jobs.length} jobs`}
          </p>
          {item.jobs.length === 0 ? (
            <p className="text-ink-muted">No job uses it yet.</p>
          ) : (
            <ul role="list" className="mt-1 flex flex-wrap gap-2">
              {item.jobs.map((job) => (
                <li key={job.id}>
                  <ButtonLink href={`/jobs/${job.id}`} size="sm" variant="ghost">
                    {job.title}
                    {job.evergreen ? ' (talent pool)' : ''}
                  </ButtonLink>
                </li>
              ))}
            </ul>
          )}
        </div>

        {item.canReuse && (
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-0 grow sm:max-w-sm">
              <Select
                aria-label={`Reuse ${item.title} on another job`}
                value={jobId}
                placeholder={options.length === 0 ? 'No job can take it' : 'Reuse on another job…'}
                disabled={options.length === 0}
                options={options.map((target) => ({
                  value: target.id,
                  label: `${target.title}${target.evergreen ? ' (talent pool)' : ''}`,
                }))}
                onChange={(e) => setJobId(e.target.value)}
              />
            </div>
            <Button
              variant="primary"
              aria-label={`Reuse ${item.title}`}
              disabled={jobId === '' || reuse.isPending}
              onClick={() => {
                if (busy.current) return;
                busy.current = true;
                setNotice(null);
                reuse.mutate();
              }}
            >
              Reuse on job
            </Button>
          </div>
        )}
        {item.status === 'active' && (
          <div>
            <Button
              variant="ghost"
              aria-label={`Archive ${item.title}`}
              onClick={() => setConfirming(true)}
            >
              Archive
            </Button>
          </div>
        )}

        {notice !== null && <p role="status">{notice}</p>}
        {reuse.isError && (
          <p role="alert" className="text-danger">
            {describeProblem(reuse.error).message}
          </p>
        )}
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Archive ${item.title}?`}
        description={
          item.jobs.length === 0
            ? 'No new job will be able to use it. Attempts already taken are kept.'
            : `No new job will be able to use it. The ${item.jobs.length} job${
                item.jobs.length === 1 ? '' : 's'
              } that already use it, and every attempt taken, keep it.`
        }
        confirmLabel="Archive"
        tone="danger"
        onConfirm={async () => {
          await watchAccess(
            queryClient,
            rpc.assessments.library.archive.mutate({ assessmentId: item.assessmentId }),
          );
          setNotice('Archived.');
          await queryClient.invalidateQueries({ queryKey: KEY });
        }}
        getErrorMessage={(error) => describeProblem(error).message}
      />
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div>
      <dt className="text-ink-muted">{label}</dt>
      <dd className="font-medium tabular-nums">{value}</dd>
    </div>
  );
}
