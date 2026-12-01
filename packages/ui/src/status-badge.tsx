// Type-only on purpose: browser bundles must never include database code.
import type { ApplicationStatus } from '@aptura/db';
import { Badge, type BadgeTone } from './badge.js';

export type Audience = 'expert' | 'ops';
export type StatusMeta = { label: string; tone: BadgeTone };

/**
 * Expert wording is plain and kind; ops wording is precise.
 *
 * Expert labels must stay true however the status was reached. For example, `declined` also covers
 * an expert turning down an offer, and `passed` can happen on a job with no assessment.
 */
const APPLICATION_STATUS: Record<ApplicationStatus, Record<Audience, StatusMeta>> = {
  draft: {
    expert: { label: 'Not submitted yet', tone: 'neutral' },
    ops: { label: 'Draft', tone: 'neutral' },
  },
  submitted: {
    expert: { label: 'Application received', tone: 'info' },
    ops: { label: 'Submitted', tone: 'info' },
  },
  in_assessment: {
    expert: { label: 'Assessment stage', tone: 'info' },
    ops: { label: 'In assessment', tone: 'info' },
  },
  passed: {
    expert: { label: 'Passed review', tone: 'success' },
    ops: { label: 'Passed', tone: 'success' },
  },
  declined: {
    expert: { label: 'Not going ahead', tone: 'neutral' },
    ops: { label: 'Declined', tone: 'danger' },
  },
  offered: {
    expert: { label: 'You have an offer', tone: 'warning' },
    ops: { label: 'Offer sent', tone: 'warning' },
  },
  onboarding: {
    expert: { label: 'Getting set up', tone: 'info' },
    ops: { label: 'Onboarding', tone: 'info' },
  },
  ready: {
    expert: { label: 'Ready for a project', tone: 'success' },
    ops: { label: 'Ready to staff', tone: 'success' },
  },
  staffed: {
    expert: { label: 'On a project', tone: 'success' },
    ops: { label: 'Staffed', tone: 'success' },
  },
  withdrawn: {
    expert: { label: 'Withdrawn', tone: 'neutral' },
    ops: { label: 'Withdrawn', tone: 'neutral' },
  },
};

/** The label and tone for a status. Also useful for filters, so they match the badges. */
export function applicationStatusMeta(status: ApplicationStatus, audience: Audience): StatusMeta {
  return APPLICATION_STATUS[status][audience];
}

export type StatusBadgeProps = {
  status: ApplicationStatus;
  audience: Audience;
  className?: string;
};

export function StatusBadge({ status, audience, className }: StatusBadgeProps) {
  const { label, tone } = applicationStatusMeta(status, audience);
  return (
    <Badge tone={tone} className={className}>
      {label}
    </Badge>
  );
}
