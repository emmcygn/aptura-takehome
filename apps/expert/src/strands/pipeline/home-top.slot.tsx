import { ButtonLink } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import type { PageProps } from '../../pages';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { choseFinishLater, WELCOME_PATH, welcomeStatusKey } from './welcome-state';

/**
 * The top of Home. Until the server says the setup is finished (a CV and the setup details),
 * a visit to Home goes to `/welcome`. Once the expert chooses "I'll finish later", Home shows
 * this banner instead, for the rest of the visit. Nothing else is gated: other pages, the
 * profile page and sign-out always open. If the status can't be read, nothing happens.
 *
 * It reads once the job list has answered, so that list stays Home's first request.
 */
export default function HomeTopSlot({ params }: PageProps) {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const navigate = useNavigate();
  const status = useQuery({
    ...scope.query(welcomeStatusKey(accountId), (rpc, signal) =>
      rpc.onboarding.status.query(undefined, { signal }),
    ),
    staleTime: 0,
    retry: false,
    enabled: params.after === 'jobs',
  });
  const data = status.data ?? null;
  const unfinished = data !== null && typeof data === 'object' && data.complete === false;
  const later = choseFinishLater(accountId) || data?.shouldRedirect === false;

  useEffect(() => {
    if (unfinished && data?.shouldRedirect !== false && !later)
      void navigate({ to: WELCOME_PATH, replace: true });
  }, [unfinished, later, navigate]);

  if (!unfinished || !later) return null;
  const next = data.cv ? 'your details' : 'your CV';
  return (
    <section
      aria-labelledby="finish-setup-heading"
      data-testid="finish-setup"
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-ink bg-subtle p-card sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id="finish-setup-heading" className="font-heading text-xl">
          Finish setting up ({data.done} of 2 done)
        </h2>
        <p className="text-ink-muted">
          Add {next} so we can match you with projects in your field. It takes about a minute.
        </p>
      </div>
      <ButtonLink
        href={WELCOME_PATH}
        variant="primary"
        className="self-start"
        aria-label={`Finish setting up: add ${next}`}
      >
        {data.done === 0 ? 'Start setup' : 'Continue setup'}
      </ButtonLink>
    </section>
  );
}
