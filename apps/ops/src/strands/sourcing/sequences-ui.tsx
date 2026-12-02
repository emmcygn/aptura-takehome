import { EmptyState, TextLink } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { usePrivateApi } from '../../router';

/*
 * Outreach sequences and the template builder sit behind OUTREACH_SEQUENCES on the
 * API. The ops app asks `outreach.features` (always there, reads one setting) and
 * shows nothing of either feature, and calls none of its procedures, while it is off.
 */

export function useSequencesEnabled(): boolean | undefined {
  const scope = usePrivateApi();
  const features = useQuery(
    scope.query(['sourcing', 'features'], (rpc, signal) =>
      rpc.outreach.features.query(undefined, { signal }),
    ),
  );
  return features.data?.sequences;
}

/** The one link the Outreach page shows: nothing at all while the flag is off. */
export function SequencesLink() {
  const enabled = useSequencesEnabled();
  if (enabled !== true) return null;
  return (
    <p className="flex flex-wrap gap-4">
      <TextLink href="/outreach/sequences">Sequences</TextLink>
      <TextLink href="/outreach/templates">Email templates</TextLink>
    </p>
  );
}

/** Renders the page only when the flag is on. */
export function SequencesGate({ children }: { children: ReactNode }) {
  const enabled = useSequencesEnabled();
  if (enabled === undefined) return <p role="status">Loading…</p>;
  if (!enabled) {
    return (
      <EmptyState
        title="Outreach sequences are turned off."
        description="Set OUTREACH_SEQUENCES=on for the API and worker to use sequences and the template builder."
      />
    );
  }
  return <>{children}</>;
}

export const STOP_LABELS: Record<string, string> = {
  replied: 'Replied',
  signed_up: 'Signed up',
  unsubscribed: 'Unsubscribed',
  bounced: 'Bounced',
  suppressed: 'Suppressed',
  do_not_contact: 'Do not contact',
  erased: 'Erased',
  no_email: 'No email',
  send_failed: 'Send failed',
  unknown_outcome: 'Outcome unknown: check before resending',
  stopped_by_ops: 'Stopped by ops',
};

export const ENROLL_OUTCOMES: Record<string, string> = {
  enrolled: 'Enrolled',
  already_enrolled: 'Already in this sequence',
  not_found: 'Not found',
  sequence_not_found: 'Sequence not found',
  ...STOP_LABELS,
};

export const PROBLEM_LABELS: Record<string, string> = {
  unknown_variable: 'Unknown variable',
  markup_not_allowed: 'HTML, scripts and event handlers are not allowed',
  bad_url: 'Links must be http(s) (images https), or {{inviteLink}} / {{unsubscribeLink}}',
  footer_required: 'Add exactly one footer block',
  footer_last: 'The footer must be the last block',
  project_variable_needs_project: '{{projectName}} needs a sequence with a project',
};
