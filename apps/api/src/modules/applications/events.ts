import {
  applicationSteps,
  applications,
  assessmentAttempts,
  assessments,
  jobs,
  jobSteps,
  type Tx,
} from '@aptura/db';
import { ASSESSMENT_KINDS, STEP_KINDS } from '@aptura/db/enums';
import { and, eq } from 'drizzle-orm';
import {
  defineEvents,
  withEventChecks,
  type VerifiedEventSubject,
} from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';
import { lifecycleEvents } from './lifecycle-events.js';
import { reviewEvents } from './review-events.js';

const subjects = ['application_step', 'project'] as const;
const testKinds = ['assessment', 'project_test'] as const;
const reasons = ['handed_in', 'time_limit'] as const;
const identity = {
  applicationId: f.nullable(f.id()),
  projectId: f.nullable(f.id()),
};
const definitions = defineEvents({
  'step.submitted': {
    subjectType: subjects,
    payload: {
      ...identity,
      stepKind: f.enum(testKinds),
      assessmentId: f.id(),
      assessmentKind: f.enum(ASSESSMENT_KINDS),
      attemptId: f.id(),
      awaiting: f.enum(['system', 'ops']),
      endReason: f.enum(reasons),
    },
  },
  'step.completed': {
    subjectType: subjects,
    payload: {
      ...identity,
      stepKind: f.enum(STEP_KINDS),
      assessmentId: f.nullable(f.id()),
      assessmentKind: f.nullable(f.enum(ASSESSMENT_KINDS)),
      attemptId: f.nullable(f.id()),
      endReason: f.nullable(f.enum(reasons)),
      passed: f.boolean(),
      score: f.nullable(f.number()),
      carriedOver: f.boolean(),
      cause: f.enum(['decision', 'correction', 'fallback', 'proof']),
    },
  },
  'step.reopened': {
    subjectType: subjects,
    payload: {
      stepKind: f.enum(STEP_KINDS),
      attemptId: f.nullable(f.id()),
      cause: f.enum([
        'identity_retry',
        'contract_retry',
        'attempt_voided',
        'attempt_expired',
        'attempt_ended',
        'proof_expired',
        'carried_result_ended',
      ]),
    },
  },
});

function getStep(tx: Tx, event: VerifiedEventSubject) {
  return tx
    .select({
      step: applicationSteps,
      kind: jobSteps.kind,
      assessmentId: jobSteps.assessmentId,
      projectId: jobs.projectId,
    })
    .from(applicationSteps)
    .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .where(
      and(
        eq(applicationSteps.id, event.subjectId),
        event.expertId === undefined ? undefined : eq(applications.expertId, event.expertId),
      ),
    );
}

function getAttempt(tx: Tx, expertId: string, attemptId: string) {
  return tx
    .select({
      attempt: assessmentAttempts,
      assessmentKind: assessments.kind,
    })
    .from(assessmentAttempts)
    .innerJoin(assessments, eq(assessments.id, assessmentAttempts.assessmentId))
    .where(and(eq(assessmentAttempts.id, attemptId), eq(assessmentAttempts.expertId, expertId)));
}

const stepEvents = withEventChecks(definitions, {
  'step.submitted': async (tx, event, payload) => {
    if (event.actor !== null || event.expertId === undefined) return false;
    const [saved] = await getAttempt(tx, event.expertId, payload.attemptId);
    if (
      saved?.attempt.status !== 'submitted' ||
      saved.assessmentKind !== payload.assessmentKind ||
      saved.attempt.assessmentId !== payload.assessmentId ||
      saved.attempt.applicationId !== payload.applicationId ||
      saved.attempt.awaiting !== payload.awaiting ||
      saved.attempt.endReason !== payload.endReason
    )
      return false;
    if (event.subjectType === 'project') {
      return (
        payload.stepKind === 'project_test' &&
        saved.attempt.applicationStepId === null &&
        payload.projectId === event.subjectId &&
        saved.attempt.projectId === event.subjectId
      );
    }
    const [step] = await getStep(tx, event);
    return (
      saved.attempt.applicationStepId === event.subjectId &&
      step?.kind === payload.stepKind &&
      payload.projectId === (step.kind === 'project_test' ? step.projectId : null) &&
      (saved.attempt.projectId === null || saved.attempt.projectId === payload.projectId) &&
      step.step.status === 'in_progress'
    );
  },
  'step.completed': async (tx, event, payload) => {
    if (event.actor !== null || event.expertId === undefined) return false;
    const isTest = payload.stepKind === 'assessment' || payload.stepKind === 'project_test';
    if (isTest !== (payload.assessmentId !== null && payload.assessmentKind !== null)) return false;
    if (!isTest && (payload.assessmentId !== null || payload.assessmentKind !== null)) return false;
    if ((payload.attemptId === null) !== (payload.endReason === null)) return false;
    const [saved] =
      payload.attemptId === null ? [] : await getAttempt(tx, event.expertId, payload.attemptId);
    if (
      payload.attemptId !== null &&
      (!isTest ||
        saved?.assessmentKind !== payload.assessmentKind ||
        saved.attempt.assessmentId !== payload.assessmentId ||
        saved.attempt.endReason !== payload.endReason ||
        saved.attempt.passed !== payload.passed ||
        saved.attempt.finalScore !== payload.score ||
        saved.attempt.gradedAt === null ||
        !['graded', 'expired'].includes(saved.attempt.status))
    )
      return false;
    if (event.subjectType === 'project') {
      return (
        payload.stepKind === 'project_test' &&
        payload.applicationId === null &&
        payload.projectId === event.subjectId &&
        !payload.carriedOver &&
        (saved === undefined ||
          (saved.attempt.applicationStepId === null && saved.attempt.projectId === event.subjectId))
      );
    }
    const [row] = await getStep(tx, event);
    return (
      row !== undefined &&
      row.kind === payload.stepKind &&
      row.assessmentId === payload.assessmentId &&
      row.step.applicationId === payload.applicationId &&
      (row.kind === 'project_test'
        ? payload.projectId === row.projectId
        : payload.projectId === null || payload.projectId === row.projectId) &&
      row.step.status === (payload.passed ? 'passed' : 'failed') &&
      row.step.score === payload.score &&
      row.step.carriedOver === payload.carriedOver &&
      row.step.resultAttemptId === payload.attemptId &&
      (saved === undefined ||
        row.step.carriedOver ||
        saved.attempt.applicationStepId === event.subjectId)
    );
  },
  'step.reopened': async (tx, event, payload) => {
    if (event.actor !== null || event.expertId === undefined) return false;
    const [saved] =
      payload.attemptId === null ? [] : await getAttempt(tx, event.expertId, payload.attemptId);
    if (payload.attemptId !== null && saved === undefined) return false;
    if (event.subjectType === 'project') {
      return (
        payload.stepKind === 'project_test' &&
        saved?.attempt.projectId === event.subjectId &&
        saved.attempt.applicationStepId === null
      );
    }
    const [row] = await getStep(tx, event);
    return (
      row?.kind === payload.stepKind &&
      row.step.status !== 'passed' &&
      row.step.status !== 'waived' &&
      (saved === undefined || saved.attempt.assessmentId === row.assessmentId)
    );
  },
});

export const events = { ...stepEvents, ...lifecycleEvents, ...reviewEvents };
