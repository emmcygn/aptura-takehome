import {
  applicationSteps,
  applications,
  contracts,
  files,
  jobSteps,
  sessions,
  users,
} from '@aptura/db';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { coreEvents } from '../core-events.js';
import { withEventChecks, type EventSubjectCheck } from '../registry/define-events.js';

const checkFile: EventSubjectCheck = async (tx, event, payload) => {
  if (event.actor === null) return false;
  const viewing = event.type === 'file.viewed';
  const [file] = await tx
    .select({ ownerId: files.ownerUserId, role: users.role, kind: files.kind })
    .from(files)
    .innerJoin(users, eq(users.id, files.ownerUserId))
    .where(
      and(
        eq(files.id, event.subjectId),
        isNull(files.deletedAt),
        event.type === 'file.upload_requested' ? undefined : isNotNull(files.uploadedAt),
      ),
    );
  if (file === undefined) return false;
  const ownsFile = event.actor.id === file.ownerId;
  if (!ownsFile && !(viewing && event.actor.role === 'ops')) return false;
  if (event.expertId !== (file.role === 'expert' ? file.ownerId : undefined)) return false;
  if (viewing && payload['purpose'] === 'contract_review') {
    const [held] = await tx
      .select({ id: contracts.id })
      .from(contracts)
      .where(
        and(
          eq(contracts.signedFileId, event.subjectId),
          eq(contracts.expertId, file.ownerId),
          isNotNull(contracts.signedAt),
          isNull(contracts.holdReleasedAt),
        ),
      )
      .limit(1);
    if (held === undefined) return false;
  }
  return viewing
    ? payload['fileId'] === event.subjectId &&
        (event.actor.role === 'expert'
          ? payload['purpose'] === 'self_service'
          : payload['purpose'] !== 'self_service')
    : payload['kind'] === file.kind;
};

export const checkedCoreEvents = withEventChecks(coreEvents, {
  'user.registered': (_tx, event, payload) =>
    Promise.resolve(
      event.actor !== null &&
        event.actor.id === event.subjectId &&
        event.actor.role === 'expert' &&
        payload.role === event.actor.role &&
        event.expertId === event.subjectId,
    ),
  'user.signed_in': checkSession,
  'user.signed_out': checkSession,
  'file.upload_requested': checkFile,
  'file.uploaded': checkFile,
  'file.viewed': checkFile,
  'step.completed': async (tx, event, payload) => {
    if (event.actor !== null) return false;
    const [step] = await tx
      .select({
        expert: applications.expertId,
        status: applicationSteps.status,
        kind: jobSteps.kind,
        score: applicationSteps.score,
      })
      .from(applicationSteps)
      .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
      .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
      .where(
        and(eq(applicationSteps.id, event.subjectId), eq(applications.id, payload.applicationId)),
      );
    return (
      step !== undefined &&
      step.expert === event.expertId &&
      step.kind === payload.kind &&
      step.status === (payload.passed ? 'passed' : 'failed') &&
      step.score === payload.score
    );
  },
});

async function checkSession(
  tx: Parameters<EventSubjectCheck>[0],
  event: Parameters<EventSubjectCheck>[1],
  payload: { sessionId: string },
): Promise<boolean> {
  if (
    event.actor === null ||
    event.actor.id !== event.subjectId ||
    event.expertId !== (event.actor.role === 'expert' ? event.actor.id : undefined)
  ) {
    return false;
  }
  const [session] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, payload.sessionId), eq(sessions.userId, event.actor.id)));
  return session !== undefined;
}
