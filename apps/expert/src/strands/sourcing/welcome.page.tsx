import { ButtonLink, Card } from '@aptura/ui';
import { useEffect, useRef, useState } from 'react';
import { takeInvite } from '../../invite';
import { usePrivateApi } from '../../router';
import { HOME } from '../../site';

/**
 * Where a new account lands after signing up from an outreach invite. It
 * links the account to the invite once. Whether it linked is not shown in
 * detail: experts never see sourcing data.
 */
export default function Welcome() {
  const { rpc } = usePrivateApi();
  const started = useRef(false);
  const [state, setState] = useState<'working' | 'done'>('working');
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = takeInvite();
    rpc.outreach.claimInvite
      .mutate({ token })
      .catch(() => undefined)
      .finally(() => setState('done'));
  }, [rpc]);
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="font-heading text-xl">Thanks for joining</h2>
      <p>
        Your expert account is ready. Next, add your CV and details so we can match you with paid
        review projects.
      </p>
      {state === 'working' ? (
        <p role="status">Setting up your account…</p>
      ) : (
        <p role="status">Your account is set up.</p>
      )}
      <div>
        <ButtonLink href={HOME} variant="primary">
          See open opportunities
        </ButtonLink>
      </div>
    </Card>
  );
}
