import { CardSkeleton, ErrorState, Loading } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { usePrivateAccountId, usePrivateAccountName, usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import { problemText } from './application-text';
import { CurrentWork } from './current-work';
import { EligibleJobsRail } from './eligible-jobs-rail';
import { SetupStepsBar } from './setup-steps-bar';

function daysAgo(value: string | Date) {
  return Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 86_400_000));
}

export default function Page() {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const firstName = usePrivateAccountName().trim().split(/\s+/, 1)[0] ?? 'there';
  const setup = useQuery(
    scope.query(['expert-home', accountId, 'setup'], (rpc, signal) =>
      rpc.experts.mySetup.query(undefined, { signal }),
    ),
  );
  // Home-top historically waits for the jobs read. Keep that contract with the new eligible feed.
  const jobs = useQuery(
    scope.query(['expert-home', accountId, 'eligible'], (rpc, signal) =>
      rpc.jobs.eligible.query(undefined, { signal }),
    ),
  );

  return (
    <div className="flex w-full min-w-0 max-w-6xl flex-col gap-6 overflow-x-clip">
      <PageSlot
        name="home-top"
        params={jobs.data != null || jobs.isError ? { after: 'jobs' } : {}}
      />
      {setup.data == null ? (
        setup.isError ? (
          <ErrorState
            title="Could not load your setup"
            message={problemText(setup.error)}
            onRetry={() => setup.refetch()}
          />
        ) : (
          <Loading label="Loading your setup…">
            <CardSkeleton />
          </Loading>
        )
      ) : (
        <header>
          <h2 className="font-heading text-3xl tracking-tight">
            {setup.data.returning ? `Welcome back, ${firstName}` : `Welcome, ${firstName}`}
          </h2>
          {setup.data.returning && setup.data.lastProject !== null ? (
            <p className="mt-1 text-ink-muted">
              Last project: {setup.data.lastProject.name}
              {setup.data.lastProject.endedAt &&
                `, ended ${daysAgo(setup.data.lastProject.endedAt)} days ago`}
              .
            </p>
          ) : (
            <p className="mt-1 text-ink-muted">
              Complete the steps below, then you’re ready for paid work.
            </p>
          )}
        </header>
      )}
      <div className="grid min-w-0 gap-8 lg:grid-cols-3 lg:items-start">
        <div className="flex min-w-0 flex-col gap-8 lg:col-span-2">
          <SetupStepsBar />
          <div className="lg:hidden">
            <EligibleJobsRail />
          </div>
          <CurrentWork />
          <PageSlot name="home-calls" params={{}} />
        </div>
        <div className="hidden min-w-0 lg:block">
          <EligibleJobsRail />
        </div>
      </div>
    </div>
  );
}
