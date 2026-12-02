import { ButtonLink, Card } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { buildActions } from './pending-actions';

/**
 * "What you need to do", above the jobs. Each source is its own read, and one that fails just adds
 * no card. It starts after the job list has answered, so that list is always the first request.
 */
export default function PendingActionsSlot({ params }: PageProps) {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const enabled = params.after === 'jobs';
  const useRead = <T,>(key: string, run: Parameters<typeof scope.query<T>>[1]) =>
    useQuery({
      ...scope.query(['pipeline', 'actions', accountId, key], run),
      enabled,
      retry: false,
    });
  const offers = useRead('offers', (rpc, signal) =>
    rpc.onboarding.myOffers.query(undefined, { signal }),
  );
  const proof = useRead('proof', (rpc, signal) =>
    rpc.onboarding.myProof.query({ expectedExpertId: accountId }, { signal }),
  );
  const invitations = useRead('invitations', (rpc, signal) =>
    rpc.projects.myInvitations.query(undefined, { signal }),
  );
  const steps = useRead('steps', (rpc, signal) =>
    rpc.assessments.delivery.listMine.query({}, { signal }),
  );
  const applications = useRead('applications', (rpc, signal) =>
    rpc.applications.mine.query({}, { signal }),
  );
  const payout = useRead('payout', (rpc, signal) =>
    rpc.payouts.myStatus.query(undefined, { signal }),
  );

  const actions = buildActions({
    offers: offers.data,
    proof: proof.data,
    invitations: invitations.data?.invitations,
    steps: steps.data?.steps,
    applications: applications.data?.applications,
    payout: payout.data,
  });
  if (actions.length === 0) return null;
  return (
    <section aria-labelledby="pending-actions-heading" className="flex min-w-0 flex-col gap-3">
      <h2 id="pending-actions-heading" className="font-heading text-2xl">
        What you need to do
      </h2>
      <ul role="list" className="flex min-w-0 flex-col gap-3" data-testid="pending-actions">
        {actions.map((action) => (
          <li key={action.id}>
            <Card>
              <div className="flex min-w-0 flex-col gap-3 p-card sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 flex-col gap-1">
                  <h3 className="font-heading text-lg wrap-anywhere">{action.title}</h3>
                  <p className="text-ink-muted wrap-anywhere">{action.text}</p>
                </div>
                <ButtonLink className="self-start" href={action.href} aria-label={action.label}>
                  {action.button}
                </ButtonLink>
              </div>
            </Card>
          </li>
        ))}
      </ul>
    </section>
  );
}
