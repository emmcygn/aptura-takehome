import {
  Badge,
  Button,
  ButtonLink,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  formatPay,
  type BadgeTone,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { RoleSummary } from './role-summary';
import { JobForm, stepLabel, type JobFormValues } from './job-form';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TONES: Record<string, BadgeTone> = {
  draft: 'neutral',
  published: 'success',
  closed: 'warning',
};
const LABELS: Record<string, string> = { draft: 'Draft', published: 'Published', closed: 'Closed' };

const MESSAGES: Record<string, string> = {
  stale_state:
    'Someone else changed this job after you opened it. Reload it to see their changes, then make your edit again.',
  job_not_publishable:
    'This job cannot be published yet. Fix what is listed under "Before you publish".',
  job_steps_locked:
    'Experts have already applied, so the project, steps and quizzes can no longer change. Reload to see the current job.',
  job_steps_unmanaged:
    'This job has steps this editor does not manage, so they cannot be changed here.',
  quiz_unavailable:
    'One of the chosen quizzes is not available. Only active quizzes with a published version can be used.',
  project_unavailable: 'Choose a project that is still running.',
  job_not_open: 'Only a published job can be closed. Reload to see the current job.',
  ops_inactive: 'Your account cannot change jobs right now.',
  invalid_input: 'Check the fields and try again.',
};

/** Plain words for a failed request. Sets `stale` when the job has changed under us. */
function problemText(error: unknown): { message: string; reason: string | undefined } {
  const problem = describeProblem(error);
  return {
    message: (problem.reason !== undefined && MESSAGES[problem.reason]) || problem.message,
    reason: problem.reason,
  };
}

function payText(pay: Parameters<typeof formatPay>[0]): string {
  try {
    return formatPay(pay);
  } catch {
    return 'Pay needs checking';
  }
}

export default function Page({ params }: PageProps) {
  const jobId = params.jobId ?? '';
  if (jobId === 'new') return <NewJob />;
  if (!UUID.test(jobId)) return <Missing />;
  return <ExistingJob jobId={jobId} />;
}

function Missing() {
  return (
    <EmptyState
      title="This job does not exist."
      description="It may have been removed, or the link is wrong."
      action={<ButtonLink href="/jobs">Back to jobs</ButtonLink>}
    />
  );
}

function NewJob() {
  const { rpc, query } = usePrivateApi();
  const navigate = useNavigate();
  const options = useQuery(
    query(['jobs', 'opsOptions'], (api, signal) =>
      api.jobs.opsOptions.query(undefined, { signal }),
    ),
  );

  if (options.isPending) return <p role="status">Loading projects and quizzes…</p>;
  if (options.isError) {
    return (
      <ErrorState
        message={describeProblem(options.error).message}
        onRetry={() => options.refetch()}
      />
    );
  }
  // Coming from a project page, the job starts under that project.
  const fromProject = new URLSearchParams(window.location.search).get('projectId') ?? '';
  const preset = options.data.projects.find(
    (project) => project.id === fromProject && project.selectable,
  );
  const initial: JobFormValues | null =
    preset === undefined
      ? null
      : {
          title: '',
          description: '',
          projectId: preset.id,
          requirements: [],
          skills: [],
          domains: [],
          expectedUnits: null,
          pay: null,
          assessmentIds: [],
          estimates: { cv: 3, details: 5, identity: 5, contract: 10 },
        };
  return (
    <div className="flex flex-col gap-4">
      <p className="text-ink-muted">
        A new job starts as a draft. Experts cannot see it until you publish it.
      </p>
      <JobForm
        initial={initial}
        projects={options.data.projects}
        quizzes={options.data.quizzes}
        chosenQuizzes={new Map()}
        locked={null}
        submitLabel="Create job"
        onSave={async (values) => {
          try {
            const created = await rpc.jobs.create.mutate(values);
            await navigate({ to: `/jobs/${created.jobId}` });
            return null;
          } catch (error) {
            return problemText(error).message;
          }
        }}
      />
    </div>
  );
}

function ExistingJob({ jobId }: { jobId: string }) {
  const { rpc, queryClient, query } = usePrivateApi();
  const key = ['jobs', 'opsGet', jobId] as const;
  const job = useQuery(query(key, (api, signal) => api.jobs.opsGet.query({ jobId }, { signal })));
  const [stale, setStale] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const onDirtyChange = useCallback((next: boolean) => setDirty(next), []);

  if (job.isPending) return <p role="status">Loading job…</p>;
  if (job.isError) {
    return describeProblem(job.error).reason === 'not_found' ? (
      <Missing />
    ) : (
      <ErrorState message={describeProblem(job.error).message} onRetry={() => job.refetch()} />
    );
  }
  const data = job.data;
  const { job: saved } = data;

  const reload = async () => {
    setStale(false);
    setNotice(null);
    setActionError(null);
    await queryClient.invalidateQueries({ queryKey: key });
  };
  /** Runs a change. Never reports success after a failure. */
  const run = async (action: () => Promise<string | null>): Promise<string | null> => {
    setNotice(null);
    setActionError(null);
    try {
      const done = await action();
      await queryClient.invalidateQueries({ queryKey: key });
      setNotice(done);
      return null;
    } catch (error) {
      const problem = problemText(error);
      if (problem.reason === 'stale_state') {
        setStale(true);
        await queryClient.invalidateQueries({ queryKey: key });
      }
      setActionError(problem.message);
      return problem.message;
    }
  };

  const initial: JobFormValues = {
    title: saved.title,
    description: saved.description,
    projectId: saved.projectId,
    requirements: saved.requirements,
    skills: saved.skills,
    domains: saved.domains,
    expectedUnits: saved.expectedUnits,
    pay: saved.pay,
    assessmentIds: data.assessmentIds,
    estimates: data.estimates,
  };
  const chosen = new Map(
    data.steps.flatMap((step) =>
      step.assessmentId === null
        ? []
        : [[step.assessmentId, { title: step.title ?? 'Quiz', problem: step.problem }] as const],
    ),
  );
  const published = saved.status === 'published';
  const canPublish = data.missing.length === 0 && !dirty && !stale;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Badge tone={TONES[saved.status] ?? 'neutral'}>
          {LABELS[saved.status] ?? saved.status}
        </Badge>
        {saved.projectId === null && <Badge tone="info">Always open: talent pool</Badge>}
        <span className="text-ink-muted tabular-nums">
          Revision {saved.revision} · {data.applicationCount}{' '}
          {data.applicationCount === 1 ? 'application' : 'applications'}
        </span>
        <ButtonLink href="/jobs" size="sm" className="ml-auto">
          All jobs
        </ButtonLink>
        <ButtonLink href={`/jobs/${jobId}/quiz`} size="sm">
          Build quiz
        </ButtonLink>
      </div>

      {stale && (
        <div
          role="alert"
          className="flex flex-col items-start gap-2 rounded-xl border border-danger-tint bg-danger-tint/40 p-card"
        >
          <p className="font-medium text-danger">{MESSAGES.stale_state}</p>
          <Button onClick={reload}>Reload this job</Button>
        </div>
      )}
      {notice !== null && !stale && (
        <p role="status" className="font-medium">
          {notice}
        </p>
      )}
      {actionError !== null && !stale && (
        <p role="alert" className="font-medium text-danger">
          {actionError}
        </p>
      )}

      <RoleSummary
        note="How invite and Bring back emails describe this work. Lines with nothing to show are left out."
        role={{
          roleTitle: saved.title,
          description: saved.description,
          domains: saved.domains,
          pay: saved.pay,
        }}
      />

      <Card>
        <h2 className="font-heading text-[1.5rem] leading-tight tracking-[-0.01em]">
          {published ? 'Published' : saved.status === 'closed' ? 'Closed' : 'Publish'}
        </h2>
        {data.missing.length > 0 && saved.status !== 'published' && (
          <div className="mt-2">
            <p className="font-medium">Before you publish</p>
            <ul className="list-disc pl-5">
              {data.missing.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        {dirty && (
          <p className="mt-2 text-ink-muted">
            Save your changes first. Publishing uses the saved job.
          </p>
        )}
        <p className="mt-2 text-ink-muted">
          Experts will see: {payText(saved.pay)}. Steps:{' '}
          {data.steps
            .map((step) => `${step.title ?? stepLabel(step.kind)} (${step.estimatedMinutes} min)`)
            .join(', ')}
          .
        </p>
        <div className="mt-4 flex flex-wrap gap-3">
          {!published && (
            <Button
              variant="primary"
              disabled={!canPublish}
              onClick={() =>
                run(async () => {
                  await rpc.jobs.publish.mutate({ jobId, revision: saved.revision });
                  return saved.status === 'closed'
                    ? 'The job is open again.'
                    : 'The job is published.';
                })
              }
            >
              {saved.status === 'closed' ? 'Reopen job' : 'Publish job'}
            </Button>
          )}
          {published && (
            <Button variant="danger" disabled={stale} onClick={() => setClosing(true)}>
              Close job
            </Button>
          )}
        </div>
      </Card>

      <ConfirmDialog
        open={closing}
        onOpenChange={setClosing}
        title="Close this job?"
        description="Experts will no longer be able to start or submit applications for it. Drafts cannot be submitted. Applications that were already submitted continue as normal."
        confirmLabel="Close job"
        tone="danger"
        onConfirm={async () => {
          const message = await run(async () => {
            await rpc.jobs.close.mutate({ jobId });
            return 'The job is closed.';
          });
          if (message !== null) throw new Error(message);
        }}
        getErrorMessage={(error) =>
          error instanceof Error ? error.message : 'Something went wrong. Please try again.'
        }
      />

      <JobForm
        key={`${saved.id}:${saved.revision}`}
        initial={initial}
        projects={data.projects}
        quizzes={data.quizzes}
        chosenQuizzes={chosen}
        locked={
          data.structure.locked && data.structure.reason !== null
            ? { reason: data.structure.reason, steps: data.steps }
            : null
        }
        submitLabel="Save changes"
        onDirtyChange={onDirtyChange}
        onSave={async (values) => {
          if (stale) return MESSAGES.stale_state ?? null;
          return run(async () => {
            const result = await rpc.jobs.update.mutate({
              jobId,
              revision: saved.revision,
              input: values,
            });
            return result.changed ? 'Saved.' : 'Nothing had changed, so nothing was saved.';
          });
        }}
      />
    </div>
  );
}
