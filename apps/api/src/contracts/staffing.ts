import type { OfferPay, PayDefault } from '@aptura/domain';
import { z } from 'zod';
import type { ConsentSource } from './attempts.js';

export type StaffingBlocker =
  | 'account_inactive'
  | 'pool_paused'
  | 'pool_blocked'
  | 'project_not_active'
  | 'no_ready_application'
  | 'already_agreed'
  | 'invitation_terms_differ'
  | 'hours_unavailable'
  | 'test_unavailable'
  | 'project_full'
  | 'invitations_unavailable'
  | 'terms_unavailable'
  | 'terms_changed'
  | 'selection_changed'
  | 'headcount_changed'
  | 'result_updating';

export type AgreedTerms = OfferPay & {
  hoursPerWeek: number | null;
  startsOn: string | null;
};
export type InvitationTerms = AgreedTerms & {
  message: string | null;
  expiresInDays: number;
};
export type StaffingConsent = {
  id: string;
  source: ConsentSource;
  expiresAt: Date;
  terms: AgreedTerms;
};
export type Headcount = { active: number; target: number | null };
export type AssignExpectation = {
  applicationId: string;
  consentId: string;
  terms: AgreedTerms;
};
export type StaffingRefusal =
  | { status: 'needs_consent' }
  | { status: 'already_invited'; invitationId: string }
  | { status: 'already_assigned'; assignmentId: string }
  | { status: 'needs_test'; assessmentIds: readonly string[] }
  | { status: 'needs_renewal'; steps: readonly ('identity' | 'contract')[] }
  | { status: 'not_eligible'; reason: StaffingBlocker };

export type StaffingCheck = {
  expertId: string;
  applicationId: string | null;
  staffingUrl: string;
} & (
  | {
      status: 'can_assign_now';
      consent: StaffingConsent;
      expected: AssignExpectation;
      headcount: Headcount;
    }
  | { status: 'can_invite'; defaults: PayDefault | null }
  | {
      status: 'not_eligible';
      reason: 'project_full';
      consent: StaffingConsent;
      expected: AssignExpectation;
      headcount: Headcount;
    }
  | StaffingRefusal
);

export type StaffingOutcome = { expertId: string } & (
  | { status: 'assigned' | 'already_assigned'; assignmentId: string }
  | { status: 'invited' | 'already_invited'; invitationId: string }
  | StaffingRefusal
);
export interface StaffingService {
  check(input: {
    actorId: string;
    projectId: string;
    expertIds: readonly string[];
  }): Promise<readonly StaffingCheck[]>;
  assign(input: {
    actorId: string;
    projectId: string;
    expertId: string;
    expected: AssignExpectation;
    override: { seen: Headcount; reason: string } | null;
  }): Promise<StaffingOutcome>;
  invite(input: {
    actorId: string;
    projectId: string;
    expertId: string;
    expectedApplicationId: string;
    terms: InvitationTerms;
  }): Promise<StaffingOutcome>;
}

export const staffingCheckInputSchema = z.strictObject({
  actorId: z.uuid(),
  projectId: z.uuid(),
  expertIds: z
    .array(z.uuid())
    .max(100)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: 'Expert IDs must be distinct',
    }),
});
