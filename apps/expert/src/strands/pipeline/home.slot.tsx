import { Button, ButtonLink, Card } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { PageProps } from '../../pages';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { problemText } from './application-text';
import { buildActions } from './pending-actions';

/**
 * "Next actions" on Home, above the opportunities. Each source is its own read, and one that fails just adds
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
  const availability = useRead('availability', (rpc, signal) =>
    rpc.experts.myAvailability.query(undefined, { signal }),
  );
  const setup = useRead('setup', (rpc, signal) =>
    rpc.onboarding.status.query(undefined, { signal }),
  );
  const cache = useQueryClient();
  const [confirmProblem, setConfirmProblem] = useState<string | null>(null);
  async function confirmAvailability() {
    setConfirmProblem(null);
    try {
      const next = await scope.forWrite(() => {}).experts.confirmMyAvailability.mutate();
      cache.setQueryData(['pipeline', 'actions', accountId, 'availability'], next);
    } catch (error) {
      setConfirmProblem(problemText(error));
    }
  }

  const actions = buildActions({
    offers: offers.data,
    proof: proof.data,
    invitations: invitations.data?.invitations,
    steps: steps.data?.steps,
    applications: applications.data?.applications,
    payout: payout.data,
    availability: availability.data,
    setup: setup.data ?? undefined,
  });
  const reads = [offers, proof, invitations, steps, applications, payout, availability];
  // Before every read has answered, an empty list may only mean "not yet".
  const settled = enabled && reads.every((read) => !read.isPending);
  if (actions.length === 0 && !settled) return null;
  return (
    <section aria-labelledby="pending-actions-heading" className="flex min-w-0 flex-col gap-3">
      <h2 id="pending-actions-heading" className="font-heading text-2xl">
        Next actions
      </h2>
      {actions.length === 0 ? (
        <p className="text-ink-muted" data-testid="no-pending-actions">
          Nothing needs you right now. New offers, invites and assessments show up here.
        </p>
      ) : (
        <ul role="list" className="flex min-w-0 flex-col gap-3" data-testid="pending-actions">
          {actions.map((action) => (
            <li key={action.id}>
              <Card>
                <div className="flex min-w-0 flex-col gap-3 p-card sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-col gap-1">
                    <h3 className="font-heading text-lg wrap-anywhere">{action.title}</h3>
                    <p className="text-ink-muted wrap-anywhere">{action.text}</p>
                  </div>
                  <div className="flex flex-wrap gap-2 self-start">
                    {action.confirm === 'availability' && (
                      <Button variant="secondary" onClick={confirmAvailability}>
                        Yes, still right
                      </Button>
                    )}
                    <ButtonLink href={action.href} aria-label={action.label}>
                      {action.button}
                    </ButtonLink>
                  </div>
                </div>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {confirmProblem !== null && (
        <p role="alert" className="font-medium text-danger">
          {confirmProblem}
        </p>
      )}
    </section>
  );
}
