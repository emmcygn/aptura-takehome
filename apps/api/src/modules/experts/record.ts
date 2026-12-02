import { readAvailability } from '../../core/expert-availability.js';
import { readContactPreferences } from '../../core/email/contact-preferences.js';
import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessments,
  events as eventRows,
  expertProfiles,
  expertStepResults,
  files,
  jobs,
  jobSteps,
  lockExpertsForPersonalData,
  newId,
  notes,
  projectAssignments,
  projects,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import type { RemovalReason } from '@aptura/db/enums';
import { and, asc, desc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';

type MutationContext = Pick<Context, 'db' | 'env' | 'deadline'>;

const ADD_NOTE_LIMIT: RateLimit = { name: 'experts.add_note', limit: 120, windowSeconds: 900 };
const REMOVE_POOL_LIMIT: RateLimit = {
  name: 'experts.remove_from_pool',
  limit: 60,
  windowSeconds: 900,
};

const notFound = () =>
  new AppError({ code: 'NOT_FOUND', reason: 'not_found', message: 'This expert is unavailable.' });
const wrongRole = () =>
  new AppError({ code: 'FORBIDDEN', reason: 'wrong_role', message: 'You do not have access.' });
const alreadyRemoved = () =>
  new AppError({
    code: 'CONFLICT',
    reason: 'already_removed',
    message: 'This expert has already been removed from the pool.',
  });

/** The shortest note that can explain a removal from the pool (compliance C42). */
export const REMOVAL_NOTE_MIN = 10;
const noteRequired = () =>
  new AppError({
    code: 'BAD_REQUEST',
    reason: 'note_required',
    message: `Say why this expert is being removed, in at least ${REMOVAL_NOTE_MIN} characters.`,
  });

async function requireActiveOps(db: Db | Tx, actorId: string): Promise<void> {
  const [actor] = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, actorId),
        eq(users.role, 'ops'),
        eq(users.status, 'active'),
        isNull(users.anonymizedAt),
      ),
    );
  if (actor === undefined) throw wrongRole();
}

/** Everything on the internal record, read in one consistent snapshot. */
export async function readExpertRecord(db: Db, actorId: string, expertId: string) {
  return db.transaction(
    async (tx) => {
      await requireActiveOps(tx, actorId);
      const [profile] = await tx
        .select({
          id: users.id,
          name: users.fullName,
          accountStatus: users.status,
          headline: expertProfiles.headline,
          summary: expertProfiles.summary,
          poolStatus: expertProfiles.poolStatus,
          legalName: expertProfiles.legalName,
          phone: expertProfiles.phone,
          countryCode: expertProfiles.countryCode,
          timezone: expertProfiles.timezone,
          linkedinUrl: expertProfiles.linkedinUrl,
          yearsExperience: expertProfiles.yearsExperience,
          weeklyHoursAvailable: expertProfiles.weeklyHoursAvailable,
          hourlyRateMinor: expertProfiles.hourlyRateMinor,
          rateCurrency: expertProfiles.rateCurrency,
          skills: expertProfiles.skills,
          domains: expertProfiles.domains,
          cvFileId: files.id,
          cvFilename: files.originalFilename,
          cvUploadedAt: files.uploadedAt,
        })
        .from(users)
        .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
        .leftJoin(
          files,
          and(
            eq(files.id, expertProfiles.cvFileId),
            eq(files.ownerUserId, expertId),
            isNull(files.deletedAt),
          ),
        )
        .where(and(eq(users.id, expertId), eq(users.role, 'expert')));
      if (profile === undefined) throw notFound();

      const applicationRows = await tx
        .select({
          id: applications.id,
          jobId: applications.jobId,
          jobTitle: jobs.title,
          status: applications.status,
          createdAt: applications.createdAt,
          submittedAt: applications.submittedAt,
          statusChangedAt: applications.statusChangedAt,
        })
        .from(applications)
        .innerJoin(jobs, eq(jobs.id, applications.jobId))
        .where(eq(applications.expertId, expertId))
        .orderBy(desc(applications.createdAt), desc(applications.id));
      const applicationIds = applicationRows.map(({ id }) => id);
      const stages =
        applicationIds.length === 0
          ? []
          : await tx
              .select({
                id: applicationSteps.id,
                applicationId: applicationSteps.applicationId,
                kind: jobSteps.kind,
                title: assessments.title,
                status: applicationSteps.status,
                score: applicationSteps.score,
                carriedOver: applicationSteps.carriedOver,
                statusChangedAt: applicationSteps.statusChangedAt,
                completedAt: applicationSteps.completedAt,
              })
              .from(applicationSteps)
              .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
              .leftJoin(assessments, eq(assessments.id, jobSteps.assessmentId))
              .where(inArray(applicationSteps.applicationId, applicationIds))
              .orderBy(asc(applicationSteps.applicationId), asc(jobSteps.position));
      const history =
        applicationIds.length === 0
          ? []
          : await tx
              .select({
                id: eventRows.id,
                applicationId: eventRows.subjectId,
                type: eventRows.type,
                occurredAt: eventRows.occurredAt,
                payload: eventRows.payload,
              })
              .from(eventRows)
              .where(
                and(
                  eq(eventRows.expertId, expertId),
                  eq(eventRows.subjectType, 'application'),
                  inArray(eventRows.subjectId, applicationIds),
                  like(eventRows.type, 'application.%'),
                ),
              )
              .orderBy(asc(eventRows.occurredAt), asc(eventRows.id));

      const quizResults = await tx
        .select({
          id: assessmentAttempts.id,
          assessmentId: assessmentAttempts.assessmentId,
          title: assessments.title,
          applicationId: assessmentAttempts.applicationId,
          attemptNumber: assessmentAttempts.attemptNumber,
          status: assessmentAttempts.status,
          score: assessmentAttempts.finalScore,
          passed: assessmentAttempts.passed,
          startedAt: assessmentAttempts.startedAt,
          gradedAt: assessmentAttempts.gradedAt,
        })
        .from(assessmentAttempts)
        .innerJoin(assessments, eq(assessments.id, assessmentAttempts.assessmentId))
        .where(eq(assessmentAttempts.expertId, expertId))
        .orderBy(desc(assessmentAttempts.startedAt), desc(assessmentAttempts.id));
      const resultSummary = await tx
        .select({
          id: expertStepResults.id,
          kind: expertStepResults.kind,
          assessmentId: expertStepResults.assessmentId,
          status: expertStepResults.status,
          score: expertStepResults.score,
          decidedAt: expertStepResults.decidedAt,
          expiresAt: expertStepResults.expiresAt,
        })
        .from(expertStepResults)
        .where(eq(expertStepResults.expertId, expertId))
        .orderBy(desc(expertStepResults.decidedAt), desc(expertStepResults.id));
      const assignments = await tx
        .select({
          id: projectAssignments.id,
          projectId: projects.id,
          projectName: projects.name,
          applicationId: projectAssignments.applicationId,
          roleTitle: projectAssignments.roleTitle,
          status: projectAssignments.status,
          assignedAt: projectAssignments.assignedAt,
          endedAt: projectAssignments.endedAt,
          removalReason: projectAssignments.removalReason,
          removalNote: projectAssignments.removalNote,
          removedBy: projectAssignments.removedBy,
        })
        .from(projectAssignments)
        .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
        .where(eq(projectAssignments.expertId, expertId))
        .orderBy(desc(projectAssignments.assignedAt), desc(projectAssignments.id));
      const noteRows = await tx
        .select({
          id: notes.id,
          body: notes.body,
          authorId: notes.authorUserId,
          authorName: users.fullName,
          createdAt: notes.createdAt,
        })
        .from(notes)
        .innerJoin(users, eq(users.id, notes.authorUserId))
        .where(and(eq(notes.expertId, expertId), isNull(notes.deletedAt)))
        .orderBy(desc(notes.createdAt), desc(notes.id));
      const [poolRemoval] = await tx
        .select({
          occurredAt: eventRows.occurredAt,
          reason: sql<string>`${eventRows.payload}->>'reason'`,
        })
        .from(eventRows)
        .where(
          and(
            eq(eventRows.expertId, expertId),
            eq(eventRows.type, 'expert.pool_status_changed'),
            sql`${eventRows.payload}->>'to' = 'blocked'`,
          ),
        )
        .orderBy(desc(eventRows.occurredAt), desc(eventRows.id))
        .limit(1);

      const availability = await readAvailability(tx, expertId);
      const contactPreferences = await readContactPreferences(tx, expertId);

      return {
        profile,
        availability,
        contactPreferences,
        applications: applicationRows.map((application) => ({
          ...application,
          stages: stages.filter((step) => step.applicationId === application.id),
          history: history.filter((event) => event.applicationId === application.id),
        })),
        quizResults,
        resultSummary,
        projects: assignments,
        notes: noteRows,
        poolRemoval:
          poolRemoval === undefined
            ? null
            : {
                occurredAt: poolRemoval.occurredAt,
                reason: poolRemoval.reason,
              },
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

async function mutate<T>(
  ctx: MutationContext,
  actorId: string,
  expertId: string,
  limit: RateLimit,
  work: (
    tx: Tx,
    profile: { poolStatus: (typeof expertProfiles.$inferSelect)['poolStatus'] },
  ) => Promise<T>,
): Promise<T> {
  await consumeRateLimit(ctx, limit, [actorId, expertId]);
  checkRequestDeadline(ctx.deadline);
  return retryableTransaction(ctx.db, async (tx) => {
    await lockExpertsForPersonalData(tx, [expertId], [actorId]);
    await requireActiveOps(tx, actorId);
    const [profile] = await tx
      .select({ poolStatus: expertProfiles.poolStatus })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expertId))
      .for('no key update');
    if (profile === undefined) throw notFound();
    const result = await work(tx, profile);
    checkRequestDeadline(ctx.deadline);
    return result;
  }).catch(rethrowDatabaseError);
}

async function insertNote(tx: Tx, input: { expertId: string; actorId: string; body: string }) {
  const id = newId();
  await tx.insert(notes).values({
    id,
    expertId: input.expertId,
    authorUserId: input.actorId,
    body: input.body,
  });
  await recordModuleEvent(tx, events, {
    actor: { id: input.actorId, role: 'ops' },
    expertId: input.expertId,
    type: 'note.created',
    subjectType: 'note',
    subjectId: id,
    payload: {},
  });
  return id;
}

export function addExpertNote(
  ctx: MutationContext,
  actorId: string,
  input: { expertId: string; body: string },
) {
  return mutate(ctx, actorId, input.expertId, ADD_NOTE_LIMIT, async (tx) => ({
    noteId: await insertNote(tx, { ...input, actorId }),
  }));
}

export function removeExpertFromPool(
  ctx: MutationContext,
  actorId: string,
  input: { expertId: string; reason: RemovalReason; note?: string | undefined },
) {
  // Removal is final, so it always says why (compliance C42).
  if ((input.note?.trim().length ?? 0) < REMOVAL_NOTE_MIN) return Promise.reject(noteRequired());
  return mutate(ctx, actorId, input.expertId, REMOVE_POOL_LIMIT, async (tx, profile) => {
    if (profile.poolStatus === 'blocked') throw alreadyRemoved();
    await tx
      .update(expertProfiles)
      .set({ poolStatus: 'blocked' })
      .where(eq(expertProfiles.userId, input.expertId));
    if (input.note !== undefined) {
      await insertNote(tx, { expertId: input.expertId, actorId, body: input.note });
    }
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      expertId: input.expertId,
      type: 'expert.pool_status_changed',
      subjectType: 'expert_profile',
      subjectId: input.expertId,
      payload: { from: profile.poolStatus, to: 'blocked', reason: input.reason },
    });
    return { expertId: input.expertId, status: 'blocked' as const };
  });
}
