import {
  getAttemptCutoff,
  type AssessmentKind,
  type Db,
  type readSavedAssessmentAttempts,
  type Tx,
} from '@aptura/db';
import type { TestStepKind } from './results.js';

export type ConsentSource = { kind: 'invitation' | 'offer'; id: string };
export type AssessmentTarget =
  | { kind: 'application_step'; applicationStepId: string }
  | {
      kind: 'project_requirement';
      projectId: string;
      assessmentId: string;
      consent: ConsentSource;
    };

export type AccessReason =
  | 'not_found'
  | 'account_blocked'
  | 'application_closed'
  | 'step_locked'
  | 'step_done'
  | 'result_pending'
  | 'project_not_active'
  | 'consent_required'
  | 'requirement_changed'
  | 'assessment_not_published';

export interface AssessmentBinding {
  assessmentId: string;
  stepKind: TestStepKind;
  applicationStepId: string | null;
  applicationId: string | null;
  project: { id: string; title: string } | null;
  consent: (ConsentSource & { acceptanceId: string }) | null;
}

export type AccessCheck =
  { ok: true; binding: AssessmentBinding } | { ok: false; reason: AccessReason };

export type EndReason =
  'handed_in' | 'time_limit' | 'access_ended' | 'ops_ended' | 'consent_withdrawn' | 'erased';

export type AttemptProgress = {
  attemptId: string;
  attemptNumber: number;
  assessmentId: string;
  versionId: string;
  assessmentKind: AssessmentKind;
  startedAt: Date;
  submittedAt: Date | null;
} & (
  | { state: 'open'; cutoffAt: Date | null; awaiting: 'expert' | 'system' }
  | {
      state: 'waiting';
      awaiting: 'system' | 'ops';
      endReason: 'handed_in' | 'time_limit';
      failureCode: 'marking_failed' | 'recording_failed' | null;
    }
  | {
      state: 'decided';
      passed: boolean;
      score: number | null;
      decidedAt: Date;
      resultValidDays: number | null;
      endReason: 'handed_in' | 'time_limit';
    }
  | {
      state: 'no_result';
      endedAt: Date | null;
      endReason: 'time_limit' | 'access_ended' | 'ops_ended' | 'erased';
    }
  | { state: 'voided'; endedAt: Date | null }
);

export type StartStatus =
  | { status: 'ready'; versionId: string; remaining: number | null }
  | { status: 'resume'; attemptId: string; cutoffAt: Date | null }
  | { status: 'cooldown'; retryAt: Date }
  | { status: 'ops_required'; reason: 'no_attempts_left' | 'access_ended' }
  | { status: 'blocked'; reason: AccessReason | 'already_passed' | 'result_updating' }
  | { status: 'other_attempt_open'; attemptId: string };

export interface AssessmentAccess {
  assertCanStart(
    tx: Tx,
    input: {
      expertId: string;
      target: AssessmentTarget;
      asOf: Date;
    },
  ): Promise<AccessCheck>;
  assertCanContinue(
    tx: Tx,
    input: {
      expertId: string;
      attemptId: string;
      asOf: Date;
    },
  ): Promise<AccessCheck>;
}

export interface AttemptProgressReader {
  read(
    tx: Tx,
    input: {
      expertId: string;
      attemptIds: readonly string[];
      asOf: Date;
    },
  ): Promise<readonly AttemptProgress[]>;
  getStartStatus(
    tx: Tx,
    input: {
      expertId: string;
      target: AssessmentTarget;
      asOf: Date;
    },
  ): Promise<StartStatus>;
}

export { getAttemptCutoff } from '@aptura/db';

export type AttemptActionInput = {
  actorId: string;
  expertId: string;
  requestId: string;
  reason: string;
};
export type EndAttemptResult =
  | { status: 'ended' | 'already_ended'; attemptId: string }
  | {
      status: 'refused';
      reason:
        | 'not_found'
        | 'wrong_role'
        | 'invalid_input'
        | 'request_id_reused'
        | 'result_pending'
        | 'already_decided';
    };
export type GrantResult =
  | { status: 'granted'; grantId: string; remaining: number }
  | {
      status: 'refused';
      reason:
        | AccessReason
        | 'wrong_role'
        | 'invalid_input'
        | 'request_id_reused'
        | 'attempts_available'
        | 'attempt_open'
        | 'already_passed'
        | 'result_updating'
        | 'grant_limit_reached';
    };

export interface AttemptOpsActions {
  end(
    db: Db,
    input: AttemptActionInput & {
      attemptId: string;
    },
  ): Promise<EndAttemptResult>;
  grant(
    db: Db,
    input: AttemptActionInput & {
      target: AssessmentTarget;
    },
  ): Promise<GrantResult>;
}

/** Use after acquiring the relevant locks and sampling the database clock. */
export function hasAttemptReachedCutoff(dueAt: Date | string | null, asOf: Date): boolean {
  const cutoff = getAttemptCutoff(dueAt);
  return cutoff !== null && asOf >= cutoff;
}

type SavedAttempt = Awaited<ReturnType<typeof readSavedAssessmentAttempts>>[number];

/** Interpret the persisted snapshot. The command owns any close or grade at cutoff. */
export function toAttemptProgress(row: SavedAttempt): AttemptProgress {
  const {
    attemptId,
    attemptNumber,
    assessmentId,
    versionId,
    assessmentKind,
    startedAt,
    submittedAt,
  } = row;
  const identity = {
    attemptId,
    attemptNumber,
    assessmentId,
    versionId,
    assessmentKind,
    startedAt: new Date(startedAt),
    submittedAt: submittedAt === null ? null : new Date(submittedAt),
  };
  const {
    status,
    endedAt,
    endReason,
    awaiting,
    failureCode,
    decidedAt,
    passed,
    score,
    resultValidDays,
  } = row;
  if (status === 'in_progress' && (awaiting === 'expert' || awaiting === 'system')) {
    return { ...identity, state: 'open', awaiting, cutoffAt: getAttemptCutoff(row.dueAt) };
  }
  if (
    status === 'submitted' &&
    (awaiting === 'system' || awaiting === 'ops') &&
    (endReason === 'handed_in' || endReason === 'time_limit')
  ) {
    return { ...identity, state: 'waiting', awaiting, failureCode, endReason };
  }
  if (
    (status === 'graded' || status === 'expired') &&
    passed !== null &&
    decidedAt !== null &&
    (endReason === 'handed_in' || endReason === 'time_limit')
  ) {
    return {
      ...identity,
      state: 'decided',
      passed,
      score,
      decidedAt: new Date(decidedAt),
      resultValidDays,
      endReason,
    };
  }
  if (
    status === 'expired' &&
    (endReason === 'time_limit' ||
      endReason === 'access_ended' ||
      endReason === 'ops_ended' ||
      endReason === 'erased' ||
      endReason === 'consent_withdrawn')
  ) {
    return {
      ...identity,
      state: 'no_result',
      endedAt: endedAt === null ? null : new Date(endedAt),
      endReason: endReason === 'consent_withdrawn' ? 'access_ended' : endReason,
    };
  }
  if (status === 'voided') {
    return { ...identity, state: 'voided', endedAt: endedAt === null ? null : new Date(endedAt) };
  }
  throw new Error('Saved attempt progress is inconsistent');
}
