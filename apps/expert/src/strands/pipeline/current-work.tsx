import {
  Badge,
  ButtonLink,
  CardSkeleton,
  ErrorState,
  formatAmount,
  formatPay,
  Loading,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { problemText } from './application-text';

const TRACK = ['Invited', 'Test', 'Paperwork', 'Ready', 'Staffed'] as const;

function Tracker({ at }: { at: number }) {
  return (
    <div aria-label={`Progress: ${TRACK[at]}`} className="mt-3">
      <div className="flex items-center" aria-hidden="true">
        {TRACK.map((label, index) => (
          <div key={label} className="flex flex-1 items-center last:flex-none">
            <span
              className={`size-2.5 rounded-full ${index <= at ? 'bg-ink' : 'border border-line bg-canvas'}`}
            />
            {index < TRACK.length - 1 && (
              <span className={`h-px flex-1 ${index < at ? 'bg-ink' : 'bg-line'}`} />
            )}
          </div>
        ))}
      </div>
      <div className="mt-1 grid grid-cols-5 gap-1 text-[0.6875rem] text-ink-muted">
        {TRACK.map((label) => (
          <span key={label}>{label}</span>
        ))}
      </div>
    </div>
  );
}

export function CurrentWork() {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const query = <T,>(name: string, run: Parameters<typeof scope.query<T>>[1]) =>
    useQuery(scope.query(['expert-home', accountId, name], run));
  const invitations = query('invitations', (rpc, signal) =>
    rpc.projects.myInvitations.query(undefined, { signal }),
  );
  const setup = query('setup', (rpc, signal) => rpc.experts.mySetup.query(undefined, { signal }));
  const payments = query('recent-payments', (rpc, signal) =>
    rpc.payouts.myPayments.query(undefined, { signal }),
  );
  const earnings = query('earnings', (rpc, signal) =>
    rpc.experts.myEarnings.query(undefined, { signal }),
  );
  const reads = [invitations, setup, payments, earnings];
  const failed = reads.find(({ isError }) => isError);
  if (failed) {
    return (
      <ErrorState
        title="Could not load your work"
        message={problemText(failed.error)}
        onRetry={() => void Promise.all(reads.map((read) => read.refetch()))}
      />
    );
  }
  if (reads.some(({ data }) => data == null)) {
    return (
      <Loading label="Loading your work…">
        <CardSkeleton />
      </Loading>
    );
  }

  const activeInvites = invitations.data!.invitations.filter(
    ({ status }) => status === 'pending' || status === 'accepted',
  );
  const lastProject = setup.data!.lastProject;
  const invoice =
    lastProject === null
      ? undefined
      : payments.data!.items.find(
          ({ projectName, payoutStatus }) =>
            projectName === lastProject.name && payoutStatus === 'paid',
        );
  const earnedCurrency = earnings.data!.primaryCurrency;
  const earnedMinor =
    earnings.data!.earned.find(({ currency }) => currency === earnedCurrency)?.minor ?? 0;
  const paid =
    invoice === undefined
      ? earnedMinor > 0
        ? { minor: earnedMinor, currency: earnedCurrency, href: '/payments' }
        : null
      : {
          minor: invoice.totalMinor,
          currency: invoice.currency,
          href: `/payments/${invoice.invoiceId}`,
        };
  const empty = activeInvites.length === 0 && lastProject === null;
  return (
    <section aria-labelledby="current-work-heading" className="flex min-w-0 flex-col gap-3">
      <h2 id="current-work-heading" className="font-heading text-2xl">
        Your work
      </h2>
      {empty && (
        <p className="text-ink-muted">
          Invites, active projects and recently completed work will appear here.
        </p>
      )}
      <ul className="flex min-w-0 flex-col gap-3">
        {activeInvites.map((invite) => (
          <li key={invite.id} className="rounded-xl border border-line bg-canvas p-card">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="font-heading text-xl leading-tight wrap-anywhere">
                  {invite.projectName}
                </h3>
                {invite.jobs[0] && (
                  <p className="mt-1 text-sm text-ink-muted">{invite.jobs[0].title}</p>
                )}
              </div>
              <Badge tone="info">{invite.status === 'pending' ? 'Invited' : 'Accepted'}</Badge>
            </div>
            <Tracker at={invite.status === 'pending' ? 0 : 1} />
            <p className="mt-3 text-sm text-ink-muted">
              {invite.status === 'pending'
                ? 'Next: accept the invite'
                : 'Next: complete the project test'}
            </p>
            <p className="mt-2 font-medium">
              {formatPay({
                rateMinor: invite.rateMinor,
                currency: invite.currency,
                rateUnit: invite.rateUnit,
              })}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <ButtonLink href="/projects">
                {invite.status === 'pending' ? 'Accept' : 'Open'}
              </ButtonLink>
              {invite.jobs[0] && (
                <ButtonLink variant="secondary" href={`/opportunities/${invite.jobs[0].id}`}>
                  View
                </ButtonLink>
              )}
            </div>
          </li>
        ))}
        {lastProject !== null && (
          <li className="rounded-xl border border-line bg-canvas p-card">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="font-heading text-xl leading-tight wrap-anywhere">
                  {lastProject.name}
                </h3>
                <p className="mt-1 text-sm text-ink-muted">Completed project</p>
              </div>
              <Badge tone="success">Completed</Badge>
            </div>
            <p className="mt-3 text-sm text-ink-muted">This project is complete.</p>
            {paid && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                <p className="font-medium">{formatAmount(paid.minor, paid.currency)} paid</p>
                <ButtonLink variant="secondary" href={paid.href}>
                  Invoice
                </ButtonLink>
              </div>
            )}
          </li>
        )}
      </ul>
    </section>
  );
}
