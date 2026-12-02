import { Badge, Button, Card, payoutMethodSummary, TextLink } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { payoutStatusKey, type PayoutStatus } from './payout-api';

const WAITING_ON: Record<NonNullable<PayoutStatus['waitingOn']>, string> = {
  assessment: 'Reviews usually take a day.',
  offer: 'Your offer is on its way.',
  answer: 'Your offer is waiting for your answer.',
  onboarding: 'Your checks are being processed.',
  project: 'We are matching you to a project.',
  approval: 'The team approves work as it comes in.',
};

/**
 * The "while you wait" card: a 20-second payout setup offered at the moment
 * an expert has nothing else to do. Shown on the waiting pages only.
 */
export function WhileYouWaitCard() {
  const scope = usePrivateApi();
  const status = useQuery(
    scope.query(payoutStatusKey, (rpc, signal) =>
      rpc.payouts.myStatus.query(undefined, { signal }),
    ),
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const data = status.data;
  if (data === undefined) return null;
  if (data.status === 'not_started' && data.waitingOn === null) return null;

  async function start() {
    setBusy(true);
    setProblem(null);
    try {
      const { url } = await scope.rpc.payouts.startSetup.mutate({
        returnPath: location.pathname,
      });
      const next = new URL(url, location.origin);
      if (next.origin !== location.origin) throw new Error('unexpected setup page');
      location.assign(next.href);
    } catch (error) {
      setProblem(describeProblem(error).message);
      setBusy(false);
    }
  }

  if (data.status === 'ready' && data.method !== null) {
    return (
      <Card>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="payout-card">
          <Badge tone="success">Payout ready ✓</Badge>
          <span className="text-sm text-ink-muted">{payoutMethodSummary(data.method)}</span>
          <TextLink href="/payments">Payments</TextLink>
        </div>
      </Card>
    );
  }

  const attention = data.status === 'needs_attention';
  return (
    <Card>
      <div className="flex flex-col gap-2" data-testid="payout-card">
        <div className="flex items-center gap-2">
          <h2 className="font-heading text-lg">
            {attention ? 'Your bank sent a payment back' : 'While you wait'}
          </h2>
          {attention ? (
            <Badge tone="danger">Needs attention</Badge>
          ) : (
            <Badge tone="info">20 seconds</Badge>
          )}
        </div>
        <p>
          {attention
            ? 'Check your bank details so we can send it again.'
            : 'While you wait, add your bank details so nothing holds up your pay.'}
        </p>
        {!attention && (
          <p className="text-sm text-ink-muted">
            {data.waitingOn === null ? '' : `${WAITING_ON[data.waitingOn]} `}
            Your first payout goes out once your work is approved, after the required checks.
          </p>
        )}
        {problem !== null && <p role="alert">{problem}</p>}
        <div>
          <Button variant="primary" onClick={() => void start()} disabled={busy}>
            {attention ? 'Update bank details' : 'Add bank details'}
          </Button>
        </div>
      </div>
    </Card>
  );
}
