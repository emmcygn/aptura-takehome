import { ActionRow, Badge, Button, Card, formatDate, formatPay, type BadgeTone } from '@aptura/ui';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { usePrivateApi } from '../../router';
import { problemText } from './application-text';

const invitationsKey = ['pipeline', 'project-invitations'] as const;
const TONES: Record<string, BadgeTone> = {
  pending: 'info',
  accepted: 'success',
  declined: 'neutral',
  expired: 'warning',
  withdrawn: 'neutral',
};
const LABELS: Record<string, string> = {
  pending: 'Waiting for your answer',
  accepted: 'Accepted',
  declined: 'Declined',
  expired: 'Expired',
  withdrawn: 'Withdrawn',
};

function payText(pay: Parameters<typeof formatPay>[0]): string {
  try {
    return formatPay(pay);
  } catch {
    return 'Pay is in the email';
  }
}

/** Invitations to a project. Accepting opens the job, where the normal apply steps start. */
export function InvitationsSection() {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const navigate = useNavigate();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const opened = useRef(new Set<string>());
  // Ops can invite at any time, so check again now and then (swarm minor 1).
  // 20 at a time, newest first; a refresh re-reads every page already shown.
  const list = useInfiniteQuery({
    queryKey: invitationsKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      scope.rpc.projects.myInvitations.query(
        pageParam === undefined ? undefined : { cursor: pageParam },
        { signal },
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: 15_000,
  });
  const loaded = list.data?.pages.flatMap((page) => page.invitations) ?? [];

  // Coming from the email link counts as opening it, once per invitation.
  const linked = new URLSearchParams(window.location.search).get('invitation');
  const known = loaded.some((invitation) => invitation.id === linked);
  useEffect(() => {
    if (linked === null || !known || opened.current.has(linked)) return;
    opened.current.add(linked);
    void scope
      .forWrite(() => {})
      .projects.openInvitation.mutate({ invitationId: linked })
      .catch(() => undefined);
  }, [linked, known, scope]);

  async function answer(invitationId: string, response: 'accept' | 'decline') {
    setProblem(null);
    setBusy(invitationId);
    try {
      const result = await scope
        .forWrite(() => {})
        .projects.respond.mutate({ invitationId, response });
      await cache.invalidateQueries({ queryKey: invitationsKey });
      if (result.status === 'accepted') {
        const job = result.jobs[0];
        if (job !== undefined) await navigate({ to: `/opportunities/${job.id}` });
      } else if (result.status === 'expired') {
        setProblem('This invitation has expired.');
      } else if (result.status === 'unavailable') {
        setProblem('This invitation is no longer open.');
      }
    } catch (error) {
      setProblem(problemText(error));
    } finally {
      setBusy(null);
    }
  }

  const invitations = loaded;
  if (invitations.length === 0) return null;
  return (
    <section aria-labelledby="invitations-heading" className="flex min-w-0 flex-col gap-3">
      <h2 id="invitations-heading" className="font-heading text-[1.5rem] leading-tight">
        Invitations
      </h2>
      {problem !== null && (
        <p role="alert" className="font-medium text-danger">
          {problem}
        </p>
      )}
      <ul role="list" className="flex min-w-0 list-none flex-col gap-4 p-0">
        {invitations.map((invitation) => (
          <li key={invitation.id} data-testid="invitation">
            <Card title={<span className="wrap-anywhere">{invitation.projectName}</span>}>
              <div className="flex min-w-0 flex-col gap-3">
                <p>
                  <Badge tone={TONES[invitation.status] ?? 'neutral'}>
                    {LABELS[invitation.status] ?? invitation.status}
                  </Badge>
                </p>
                <p>
                  Pay:{' '}
                  {payText({
                    rateMinor: invitation.rateMinor,
                    currency: invitation.currency,
                    rateUnit: invitation.rateUnit,
                  })}
                </p>
                {invitation.message !== null && (
                  <p className="wrap-anywhere">“{invitation.message}”</p>
                )}
                {invitation.status === 'pending' && (
                  <p>Reply by {formatDate(invitation.expiresAt, { timeZone: 'UTC' })}</p>
                )}
                {invitation.jobs.map((job) => (
                  <p key={job.id}>
                    <a href={`/opportunities/${job.id}`}>See the job: {job.title}</a>
                  </p>
                ))}
                {invitation.status === 'pending' && invitation.open && (
                  <ActionRow>
                    <Button
                      variant="primary"
                      loading={busy === invitation.id}
                      loadingLabel="Accepting…"
                      onClick={() => void answer(invitation.id, 'accept')}
                    >
                      Accept
                    </Button>
                    <Button
                      disabled={busy === invitation.id}
                      onClick={() => void answer(invitation.id, 'decline')}
                    >
                      Decline
                    </Button>
                  </ActionRow>
                )}
              </div>
            </Card>
          </li>
        ))}
      </ul>
      {list.hasNextPage && (
        <div>
          <Button loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
            Show older invitations
          </Button>
        </div>
      )}
    </section>
  );
}
