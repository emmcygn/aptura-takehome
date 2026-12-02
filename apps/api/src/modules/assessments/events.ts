import {
  assessmentAdjustments,
  assessmentAttempts,
  assessments,
  assessmentVersions,
  jobQuizzes,
  jobSteps,
  type Tx,
} from '@aptura/db';
import { ASSESSMENT_KINDS } from '@aptura/db/enums';
import { and, eq } from 'drizzle-orm';
import {
  defineEvents,
  withEventChecks,
  type VerifiedEventSubject,
} from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

const identity = { assessmentId: f.id(), assessmentKind: f.enum(ASSESSMENT_KINDS) };
const ends = { endReason: f.enum(['handed_in', 'time_limit']) };
const definitions = defineEvents({
  'assessment_attempt.started': { subjectType: 'assessment_attempt', payload: identity },
  'assessment_attempt.submitted': {
    subjectType: 'assessment_attempt',
    payload: { ...identity, ...ends },
  },
  'assessment_attempt.graded': {
    subjectType: 'assessment_attempt',
    payload: { ...identity, ...ends, passed: f.boolean() },
  },
  'assessment_attempt.granted': { subjectType: 'assessment', payload: { assessmentId: f.id() } },
  'job_quiz.created': {
    subjectType: 'assessment',
    payload: { assessmentId: f.id(), jobId: f.id(), versionId: f.id() },
  },
  'job_quiz.updated': {
    subjectType: 'assessment',
    payload: { assessmentId: f.id(), jobId: f.id(), versionId: f.id() },
  },
  'job_quiz.versioned': {
    subjectType: 'assessment',
    payload: { assessmentId: f.id(), jobId: f.id(), versionId: f.id() },
  },
  'job_quiz.published': {
    subjectType: 'assessment',
    payload: { assessmentId: f.id(), jobId: f.id(), versionId: f.id() },
  },
  'assessment.reused': {
    subjectType: 'assessment',
    payload: { assessmentId: f.id(), jobId: f.id() },
  },
  'assessment.archived': { subjectType: 'assessment', payload: { assessmentId: f.id() } },
  /** An expert asked for extra time. No reason is asked for or kept (compliance C8). */
  'assessment_adjustment.requested': {
    subjectType: 'assessment_adjustment',
    payload: { assessmentId: f.id() },
  },
});

async function jobQuizEvent(
  tx: Tx,
  event: VerifiedEventSubject,
  payload: { assessmentId: string; jobId: string; versionId: string },
  published: boolean,
) {
  if (
    event.actor?.role !== 'ops' ||
    event.subjectId !== payload.assessmentId ||
    event.expertId !== undefined
  )
    return false;
  const [row] = await tx
    .select({ publishedAt: assessmentVersions.publishedAt })
    .from(jobQuizzes)
    .innerJoin(assessments, eq(assessments.id, jobQuizzes.assessmentId))
    .innerJoin(
      assessmentVersions,
      and(
        eq(assessmentVersions.id, payload.versionId),
        eq(assessmentVersions.assessmentId, assessments.id),
      ),
    )
    .where(
      and(eq(jobQuizzes.jobId, payload.jobId), eq(jobQuizzes.assessmentId, payload.assessmentId)),
    );
  return row !== undefined && (row.publishedAt !== null) === published;
}

async function lookup(
  tx: Tx,
  event: VerifiedEventSubject,
  payload: {
    assessmentId: string;
    assessmentKind: string;
  },
) {
  if (event.expertId === undefined) return undefined;
  const [row] = await tx
    .select({ attempt: assessmentAttempts, kind: assessments.kind })
    .from(assessmentAttempts)
    .innerJoin(assessments, eq(assessments.id, assessmentAttempts.assessmentId))
    .where(
      and(
        eq(assessmentAttempts.id, event.subjectId),
        eq(assessmentAttempts.expertId, event.expertId),
        eq(assessmentAttempts.assessmentId, payload.assessmentId),
      ),
    );
  return row?.kind === payload.assessmentKind ? row.attempt : undefined;
}

export const events = withEventChecks(definitions, {
  'assessment_attempt.started': async (tx, event, payload) =>
    event.actor?.role === 'expert' &&
    event.actor.id === event.expertId &&
    (await lookup(tx, event, payload))?.status === 'in_progress',
  'assessment_attempt.submitted': async (tx, event, payload) => {
    if (
      event.actor !== null &&
      (event.actor.role !== 'expert' || event.actor.id !== event.expertId)
    )
      return false;
    const attempt = await lookup(tx, event, payload);
    return attempt?.submittedAt != null && attempt.endReason === payload.endReason;
  },
  'assessment_attempt.graded': async (tx, event, payload) => {
    // The answer key grades with no actor; ops grades only by releasing a held result.
    if (event.actor !== null && event.actor.role !== 'ops') return false;
    const attempt = await lookup(tx, event, payload);
    if (event.actor !== null && attempt?.reviewedBy !== event.actor.id) return false;
    return (
      attempt?.status === 'graded' &&
      attempt.passed === payload.passed &&
      attempt.endReason === payload.endReason
    );
  },
  'assessment_attempt.granted': async (tx, event, payload) => {
    if (
      event.actor?.role !== 'ops' ||
      event.expertId === undefined ||
      event.subjectId !== payload.assessmentId
    )
      return false;
    const [row] = await tx
      .select({ id: assessments.id })
      .from(assessments)
      .where(eq(assessments.id, payload.assessmentId));
    return row !== undefined;
  },
  'job_quiz.created': (tx, event, payload) => jobQuizEvent(tx, event, payload, false),
  'job_quiz.updated': (tx, event, payload) => jobQuizEvent(tx, event, payload, false),
  'job_quiz.versioned': (tx, event, payload) => jobQuizEvent(tx, event, payload, false),
  'job_quiz.published': (tx, event, payload) => jobQuizEvent(tx, event, payload, true),
  'assessment.reused': async (tx, event, { assessmentId, jobId }) => {
    if (
      event.actor?.role !== 'ops' ||
      event.subjectId !== assessmentId ||
      event.expertId !== undefined
    )
      return false;
    const [row] = await tx
      .select({ id: jobSteps.id })
      .from(jobSteps)
      .where(and(eq(jobSteps.jobId, jobId), eq(jobSteps.assessmentId, assessmentId)));
    return row !== undefined;
  },
  'assessment_adjustment.requested': async (tx, event, { assessmentId }) => {
    if (
      event.actor?.role !== 'expert' ||
      event.expertId === undefined ||
      event.actor.id !== event.expertId
    )
      return false;
    const [row] = await tx
      .select({ status: assessmentAdjustments.status })
      .from(assessmentAdjustments)
      .where(
        and(
          eq(assessmentAdjustments.id, event.subjectId),
          eq(assessmentAdjustments.expertId, event.expertId),
          eq(assessmentAdjustments.assessmentId, assessmentId),
        ),
      );
    return row?.status === 'requested';
  },
  'assessment.archived': async (tx, event, { assessmentId }) => {
    if (
      event.actor?.role !== 'ops' ||
      event.subjectId !== assessmentId ||
      event.expertId !== undefined
    )
      return false;
    const [row] = await tx
      .select({ status: assessments.status })
      .from(assessments)
      .where(eq(assessments.id, assessmentId));
    return row?.status === 'archived';
  },
});
