import { Badge, Button, ButtonLink, CardSkeleton, ErrorState, Loading } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { problemText } from './application-text';
import {
  buildSetupSteps,
  setupLead,
  setupProgress,
  type SetupAssessment,
  type SetupInvitation,
  type SetupJob,
  type SetupSummary,
  type StepState,
} from './setup-steps';

const LABELS: Record<StepState, string> = {
  needs_refresh: 'Needs refreshing',
  todo: 'To do',
  in_progress: 'In progress',
  waiting: 'Waiting',
  done: 'Done',
};

export function SetupStepsBar() {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const cache = useQueryClient();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const query = <T,>(name: string, run: Parameters<typeof scope.query<T>>[1]) =>
    useQuery(scope.query(['expert-home', accountId, name], run));
  const setup = query('setup', (rpc, signal) => rpc.experts.mySetup.query(undefined, { signal }));
  const earnings = query('earnings', (rpc, signal) =>
    rpc.experts.myEarnings.query(undefined, { signal }),
  );
  const jobs = query('eligible', (rpc, signal) => rpc.jobs.eligible.query(undefined, { signal }));
  const invitations = query('invitations', (rpc, signal) =>
    rpc.projects.myInvitations.query(undefined, { signal }),
  );
  const assessments = query('assessments', (rpc, signal) =>
    rpc.assessments.delivery.listMine.query({}, { signal }),
  );
  const offers = query('offers', (rpc, signal) =>
    rpc.onboarding.myOffers.query(undefined, { signal }),
  );
  const reads = [setup, earnings, jobs, invitations, assessments, offers];
  const failed = reads.find(({ isError }) => isError);
  if (failed) {
    return (
      <ErrorState
        title="Could not load your setup steps"
        message={problemText(failed.error)}
        onRetry={() => void Promise.all(reads.map((read) => read.refetch()))}
      />
    );
  }
  if (reads.some(({ data }) => data == null)) {
    return (
      <Loading label="Loading your setup steps…">
        <CardSkeleton />
      </Loading>
    );
  }

  const primary = earnings.data!.primaryCurrency;
  const potential =
    earnings.data!.potential.find(({ currency }) => currency === primary)?.minor ?? 0;
  const steps = buildSetupSteps({
    setup: setup.data! as SetupSummary,
    invitations: invitations.data!.invitations as SetupInvitation[],
    assessments: assessments.data!.steps as SetupAssessment[],
    jobs: [...jobs.data!.jobs, ...earnings.data!.breakdown] as SetupJob[],
    offers: offers.data!,
    potentialMinor: potential,
    currency: primary,
  });
  const progress = setupProgress(steps);
  const open = steps.filter(({ state }) => state !== 'done');
  const done = steps.filter(({ state }) => state === 'done');
  const visible = showAll ? open : open.slice(0, 4);
  const progressPercent = progress.total === 0 ? 0 : (progress.done / progress.total) * 100;

  async function confirmAvailability() {
    setProblem(null);
    setBusy('availability');
    try {
      await scope.forWrite(() => {}).experts.confirmMyAvailability.mutate();
      await cache.invalidateQueries({ queryKey: ['expert-home', accountId] });
    } catch (error) {
      setProblem(problemText(error));
    } finally {
      setBusy(null);
    }
  }

  async function accept(invitationId: string) {
    setProblem(null);
    setBusy(`invite-${invitationId}`);
    try {
      await scope.forWrite(() => {}).projects.respond.mutate({ invitationId, response: 'accept' });
      await cache.invalidateQueries({ queryKey: ['expert-home', accountId] });
    } catch (error) {
      setProblem(problemText(error));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-labelledby="setup-steps-heading" className="min-w-0">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 id="setup-steps-heading" className="font-heading text-2xl">
            Get ready to be paid
          </h2>
          <p className="text-ink-muted">{setupLead(steps)}</p>
        </div>
        <p className="text-sm font-medium text-ink-muted">
          {progress.done} of {progress.total} done
        </p>
      </div>
      <div
        className="mb-4 h-1 overflow-hidden rounded-full bg-subtle"
        role="progressbar"
        aria-label="Setup progress"
        aria-valuemin={0}
        aria-valuemax={progress.total}
        aria-valuenow={progress.done}
        aria-valuetext={`${progress.done} of ${progress.total} steps done`}
      >
        <div
          className="h-full rounded-full bg-accent transition-[width]"
          style={{ width: `${progressPercent}%` }}
        />
      </div>
      {problem && (
        <p role="alert" className="mb-3 font-medium text-danger">
          {problem}
        </p>
      )}
      {open.length > 0 && (
        <div className="min-w-0">
          <div
            id="setup-steps-list"
            className="grid min-w-0 grid-cols-1 items-stretch gap-3 md:grid-cols-2 xl:grid-cols-3"
            data-testid="setup-steps-grid"
          >
            {visible.map((step) => (
              <article
                key={step.id}
                className="flex min-h-56 min-w-0 flex-col rounded-xl border border-line bg-canvas p-card"
              >
                <div className="mb-3">
                  <Badge
                    tone={
                      step.state === 'needs_refresh'
                        ? 'warning'
                        : step.state === 'waiting'
                          ? 'neutral'
                          : 'info'
                    }
                  >
                    {LABELS[step.state]}
                  </Badge>
                </div>
                <h3 className="font-heading text-xl leading-tight">{step.title}</h3>
                <p className="mt-2 text-sm text-ink-muted">{step.why}</p>
                <p className="mt-3 text-sm font-medium">{step.unlock}</p>
                <div className="mt-auto flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-4">
                  {step.time && (
                    <span className="whitespace-nowrap text-xs text-ink-muted">{step.time}</span>
                  )}
                  {step.confirm === 'availability' ? (
                    <div className="flex flex-wrap gap-1.5">
                      <Button
                        size="sm"
                        loading={busy === step.id}
                        onClick={() => void confirmAvailability()}
                      >
                        {step.button}
                      </Button>
                      <ButtonLink
                        size="sm"
                        variant="secondary"
                        href={step.href ?? '/profile/availability'}
                      >
                        Update
                      </ButtonLink>
                    </div>
                  ) : step.id.startsWith('invite-') ? (
                    <Button
                      loading={busy === step.id}
                      onClick={() => void accept(step.id.slice(7))}
                    >
                      {step.button}
                    </Button>
                  ) : step.href && step.button ? (
                    <ButtonLink href={step.href}>{step.button}</ButtonLink>
                  ) : null}
                </div>
              </article>
            ))}
          </div>
          {open.length > 4 && (
            <div className="mt-3">
              <Button
                variant="secondary"
                onClick={() => setShowAll((current) => !current)}
                aria-expanded={showAll}
                aria-controls="setup-steps-list"
              >
                {showAll ? 'Show fewer' : `Show all (${open.length})`}
              </Button>
            </div>
          )}
        </div>
      )}
      {done.length > 0 && (
        <ul aria-label="Completed setup steps" className="mt-3 flex flex-wrap gap-2">
          {done.map((step) => (
            <li
              key={step.id}
              className="flex items-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 text-sm text-ink-muted"
            >
              <span aria-hidden="true">✓</span> {step.title}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
