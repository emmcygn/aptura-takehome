import { assessmentAttempts, assessments, type Tx } from '@aptura/db';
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
});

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
    if (event.actor !== null) return false;
    const attempt = await lookup(tx, event, payload);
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
});
