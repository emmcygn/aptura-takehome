import {
  ActionRow,
  Button,
  ButtonLink,
  Card,
  CardSkeleton,
  ErrorState,
  formatMoney,
  Loading,
  TextLink,
} from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { AccessGate, jobQuery, privateQuery, useAccess } from './access';
import {
  applicationsKey,
  isGone,
  jobKey,
  PAUSED_ACCOUNT_TEXT,
  problemText,
  type Job,
} from './application-text';
import { ListingTerms } from './listing-terms';
import { useRefreshOnFocus } from './use-refresh';

const explanations: Readonly<Partial<Record<Job['apply']['mode'], string>>> = {
  paused: 'This job is paused. You can apply if it opens again.',
  closed: 'This job is closed to new applications.',
  blocked:
    'Your account cannot apply right now. experts@aptura.example is a demo placeholder and is not monitored.',
};

const quickApplyKey = (jobId: string) => ['pipeline', 'quick-apply', jobId] as const;
const quickApplyExplanations: Readonly<Record<string, string>> = {
  no_cv: 'Add a confirmed CV to use one-click apply.',
  details_incomplete: 'Complete your personal details to use one-click apply.',
  identity_required: 'Complete identity verification to use one-click apply.',
};

function Opportunity({ jobId }: { jobId: string }) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const navigate = useNavigate();
  const access = useAccess();
  const [problem, setProblem] = useState<string | null>(null);
  const job = useQuery(jobQuery(scope, cache, jobId));
  const quick = useQuery(
    privateQuery(scope, cache, quickApplyKey(jobId), (rpc, signal) =>
      rpc.applications.quickApplyStatus.query({ jobId }, { signal }),
    ),
  );
  useRefreshOnFocus(() => void job.refetch());

  async function start() {
    setProblem(null);
    access.onStart();
    try {
      const { applicationId } = await scope.forWrite(() => {}).applications.start.mutate({ jobId });
      // Never open an application that was started before access was lost.
      if (access.isStale()) return;
      void cache.invalidateQueries({ queryKey: applicationsKey });
      void cache.invalidateQueries({ queryKey: jobKey(jobId) });
      await navigate({ to: `/applications/${applicationId}` });
    } catch (error) {
      if (access.readIfLost(error, problemText(error)) || access.isStale()) return;
      setProblem(problemText(error));
      // Another tab may have started it, or the job may have changed.
      const latest = await job.refetch();
      if (access.isStale()) return;
      const saved = latest.data?.apply.applicationId;
      if (describeProblem(error).reason === 'already_applied' && saved) {
        await navigate({ to: `/applications/${saved}` });
      }
    }
  }

  async function applyWithSavedProfile() {
    if (job.data === undefined) return;
    setProblem(null);
    access.onStart();
    try {
      const { applicationId } = await scope
        .forWrite(() => {})
        .applications.quickApply.mutate({ jobId, revision: job.data.revision });
      if (access.isStale()) return;
      void cache.invalidateQueries({ queryKey: applicationsKey });
      void cache.invalidateQueries({ queryKey: jobKey(jobId) });
      void cache.invalidateQueries({ queryKey: quickApplyKey(jobId) });
      await navigate({ to: `/applications/${applicationId}` });
    } catch (error) {
      if (access.readIfLost(error, problemText(error)) || access.isStale()) return;
      setProblem(problemText(error));
      await Promise.all([job.refetch(), quick.refetch()]);
    }
  }

  if (job.data === undefined) {
    if (!job.isError) {
      return (
        <Loading label="Loading this job…">
          <CardSkeleton />
        </Loading>
      );
    }
    return isGone(job.error) ? (
      <ErrorState title="This job is unavailable" message="It may have closed or been paused." />
    ) : (
      <ErrorState
        title="Could not load this job"
        message={problemText(job.error)}
        onRetry={() => job.refetch()}
      />
    );
  }

  const { title, apply } = job.data;
  const { mode, applicationId } = apply;
  const explanation = explanations[mode];
  // If a refresh says the job has gone, there is nothing left to start.
  const gone = job.isError && isGone(job.error);
  return (
    <>
      <h2 className="font-heading text-[1.875rem] leading-tight tracking-[-0.01em] wrap-anywhere">
        {title}
      </h2>
      {job.isError && (
        <p role="alert">
          {gone
            ? 'This job is no longer available.'
            : 'We could not check for changes. This may be out of date.'}
        </p>
      )}
      <ListingTerms job={job.data} />
      <Card title="How selective is this?">
        <div className="flex flex-col items-start gap-3">
          {job.data.targetPassRatePct != null && (
            <p>About {job.data.targetPassRatePct} in 100 people pass this project&apos;s test.</p>
          )}
          {job.data.estimateMinor != null &&
            job.data.estimateCurrency != null &&
            job.data.expectedUnits != null && (
              <p className="font-medium">
                up to{' '}
                {formatMoney(job.data.estimateMinor, job.data.estimateCurrency).replace(
                  /([.,])00(?=\D*$)/,
                  '',
                )}{' '}
                for ~{job.data.expectedUnits} hours
              </p>
            )}
          <ButtonLink href={`/opportunities/${jobId}/practice`}>Practice first</ButtonLink>
        </div>
      </Card>
      {explanation !== undefined && !gone && <p role="status">{explanation}</p>}
      {job.data.accountPaused && (mode === 'start' || mode === 'continue') && !gone && (
        <p role="status">{PAUSED_ACCOUNT_TEXT}</p>
      )}
      {mode === 'start' &&
        quick.data?.available === false &&
        quickApplyExplanations[quick.data.reason] && (
          <p>{quickApplyExplanations[quick.data.reason]}</p>
        )}
      {problem !== null && (
        <p role="alert" className="font-medium text-danger">
          {problem}
        </p>
      )}
      <ActionRow>
        {mode === 'start' && !gone && quick.data?.available === true && (
          <Button variant="primary" loadingLabel="Applying…" onClick={applyWithSavedProfile}>
            Apply with saved profile
          </Button>
        )}
        {mode === 'start' && !gone && quick.data?.available !== true && (
          <Button variant="primary" loadingLabel="Starting…" onClick={start}>
            Start application
          </Button>
        )}
        {mode === 'continue' && applicationId !== null && (
          <ButtonLink variant="primary" href={`/applications/${applicationId}`}>
            Continue
          </ButtonLink>
        )}
        {mode !== 'start' && mode !== 'continue' && applicationId !== null && (
          <ButtonLink variant="primary" href={`/applications/${applicationId}`}>
            View application
          </ButtonLink>
        )}
      </ActionRow>
    </>
  );
}

export default function Page({ params }: PageProps) {
  const jobId = params['jobId'] ?? '';
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <p className="text-[0.8125rem]">
        <TextLink href="/opportunities">All opportunities</TextLink>
      </p>
      {/* This page also says whether the expert has applied, so it is private too. */}
      <AccessGate
        key={jobId}
        title="Could not load this job"
        message="You can no longer see this job. Try again to load it."
      >
        <Opportunity jobId={jobId} />
      </AccessGate>
    </div>
  );
}
