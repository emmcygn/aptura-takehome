import {
  assessmentAttempts,
  assessments,
  assessmentVersions,
  jobQuizzes,
  jobs,
  jobSteps,
  type Db,
} from '@aptura/db';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';
import { readJobQuizDraft } from './job-quiz-content.js';
import { attachToJob, countApplications, lockActor, lockJob } from './job-quizzes.js';

/*
 * The assessment library: every assessment and quiz in one list, with how it is
 * used. It reads counts and rules only. It never returns a question, an answer
 * or an option, so nothing here can leak the answer key to a browser.
 */

type Deps = Pick<Context, 'db'>;

const failure = (
  code: 'NOT_FOUND' | 'CONFLICT' | 'PRECONDITION_FAILED',
  reason: string,
  message: string,
) => new AppError({ code, reason, message });

/** Questions in a version's saved content, whatever its shape. Null when it cannot be read. */
function countQuestions(kind: string, content: unknown): number | null {
  if (kind === 'quiz') return readJobQuizDraft(content)?.questions.length ?? null;
  if (typeof content !== 'object' || content === null) return null;
  const record = content as Record<string, unknown>;
  for (const key of ['prompts', 'script']) {
    const list = record[key];
    if (Array.isArray(list)) return list.length;
  }
  return null;
}

/** Steps of a job that has not been applied to and that a quiz can be added to. */
const MANAGED_STEPS = /^cv,details,(assessment,)*identity,contract$/;

export async function listLibrary(db: Db) {
  return db.transaction(
    async (tx) => {
      const rows = await tx
        .select({
          id: assessments.id,
          kind: assessments.kind,
          title: assessments.title,
          status: assessments.status,
          createdAt: assessments.createdAt,
          ownerJobId: jobQuizzes.jobId,
        })
        .from(assessments)
        .leftJoin(jobQuizzes, eq(jobQuizzes.assessmentId, assessments.id))
        .orderBy(asc(assessments.title), asc(assessments.id));
      const ids = rows.map(({ id }) => id);

      const versions =
        ids.length === 0
          ? []
          : await tx
              .select({
                assessmentId: assessmentVersions.assessmentId,
                id: assessmentVersions.id,
                version: assessmentVersions.version,
                passScore: assessmentVersions.passScore,
                publishedAt: assessmentVersions.publishedAt,
                content: assessmentVersions.content,
              })
              .from(assessmentVersions)
              .where(inArray(assessmentVersions.assessmentId, ids))
              .orderBy(desc(assessmentVersions.version));
      const stats =
        ids.length === 0
          ? []
          : await tx
              .select({
                assessmentId: assessmentAttempts.assessmentId,
                attempts: sql<number>`count(*)::int`,
                graded: sql<number>`count(*) filter (where ${assessmentAttempts.passed} is not null)::int`,
                passed: sql<number>`count(*) filter (where ${assessmentAttempts.passed})::int`,
              })
              .from(assessmentAttempts)
              .where(inArray(assessmentAttempts.assessmentId, ids))
              .groupBy(assessmentAttempts.assessmentId);
      const used =
        ids.length === 0
          ? []
          : await tx
              .select({
                assessmentId: jobSteps.assessmentId,
                jobId: jobs.id,
                title: jobs.title,
                status: jobs.status,
                projectId: jobs.projectId,
                domains: jobs.domains,
              })
              .from(jobSteps)
              .innerJoin(jobs, eq(jobs.id, jobSteps.jobId))
              .where(inArray(jobSteps.assessmentId, ids))
              .orderBy(asc(jobs.title), asc(jobs.id));

      const items = rows.map((row) => {
        const own = versions.filter(({ assessmentId }) => assessmentId === row.id);
        const latestPublished = own.find(({ publishedAt }) => publishedAt !== null);
        const shown = latestPublished ?? own[0];
        const mine = stats.filter(({ assessmentId }) => assessmentId === row.id);
        const attempts = mine.reduce((sum, { attempts: n }) => sum + n, 0);
        const graded = mine.reduce((sum, { graded: n }) => sum + n, 0);
        const passed = mine.reduce((sum, { passed: n }) => sum + n, 0);
        const jobList = used.filter(({ assessmentId }) => assessmentId === row.id);
        return {
          assessmentId: row.id,
          kind: row.kind,
          title: row.title,
          status: row.status,
          /** Built in the job quiz builder, rather than one of the seeded defaults. */
          source: row.ownerJobId === null ? ('default' as const) : ('job_quiz' as const),
          /** The job whose quiz builder edits this quiz. Null for the seeded defaults. */
          ownerJobId: row.ownerJobId,
          domains: [...new Set(jobList.flatMap(({ domains }) => domains))].sort(),
          questionCount: shown === undefined ? null : countQuestions(row.kind, shown.content),
          passMark: shown === undefined ? null : Number(shown.passScore),
          versions: own
            .map(({ version, publishedAt }) => ({ version, published: publishedAt !== null }))
            .sort((a, b) => a.version - b.version),
          jobs: jobList.map(({ jobId, title, status, projectId }) => ({
            id: jobId,
            title,
            status,
            evergreen: projectId === null,
          })),
          attempts,
          graded,
          passRate: graded === 0 ? null : Math.round((passed / graded) * 100),
          canReuse: row.kind === 'quiz' && row.status === 'active' && latestPublished !== undefined,
        };
      });

      // Jobs a quiz can still be added to: nobody has applied, and the steps are the ones the editor manages.
      const candidates = await tx
        .select({ id: jobs.id, title: jobs.title, status: jobs.status, projectId: jobs.projectId })
        .from(jobs)
        .where(sql`not exists (select 1 from applications a where a.job_id = ${jobs.id})`)
        .orderBy(asc(jobs.title), asc(jobs.id));
      const steps =
        candidates.length === 0
          ? []
          : await tx
              .select({ jobId: jobSteps.jobId, kind: jobSteps.kind })
              .from(jobSteps)
              .where(
                inArray(
                  jobSteps.jobId,
                  candidates.map(({ id }) => id),
                ),
              )
              .orderBy(asc(jobSteps.jobId), asc(jobSteps.position));
      const targets = candidates
        .filter(({ id }) =>
          MANAGED_STEPS.test(
            steps
              .filter(({ jobId }) => jobId === id)
              .map(({ kind }) => kind)
              .join(','),
          ),
        )
        .map(({ id, title, status, projectId }) => ({
          id,
          title,
          status,
          evergreen: projectId === null,
        }));
      return { items, targets };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

/** Adds the assessment, at its latest published version, to another job's steps. */
export function reuseAssessment(deps: Deps, actorId: string, assessmentId: string, jobId: string) {
  return retryableTransaction(deps.db, async (tx) => {
    const job = await lockJob(tx, actorId, jobId);
    const [assessment] = await tx
      .select({ id: assessments.id, kind: assessments.kind, status: assessments.status })
      .from(assessments)
      .where(eq(assessments.id, assessmentId))
      .for('share');
    if (assessment === undefined) {
      throw failure('NOT_FOUND', 'not_found', 'This assessment is unavailable.');
    }
    if (assessment.kind !== 'quiz') {
      throw failure('CONFLICT', 'not_a_quiz', 'Only quizzes can be added to a job here.');
    }
    if (assessment.status === 'archived') {
      throw failure(
        'CONFLICT',
        'assessment_archived',
        'This quiz is archived. Archived quizzes cannot be added to jobs.',
      );
    }
    const [published] = await tx
      .select({ id: assessmentVersions.id })
      .from(assessmentVersions)
      .where(
        and(
          eq(assessmentVersions.assessmentId, assessmentId),
          sql`${assessmentVersions.publishedAt} IS NOT NULL`,
        ),
      )
      .limit(1);
    if (assessment.status !== 'active' || published === undefined) {
      throw failure('CONFLICT', 'assessment_unpublished', 'Publish this quiz before reusing it.');
    }
    const steps = await tx
      .select({ kind: jobSteps.kind, assessmentId: jobSteps.assessmentId })
      .from(jobSteps)
      .where(eq(jobSteps.jobId, job.id))
      .orderBy(asc(jobSteps.position));
    if (steps.some((step) => step.assessmentId === assessmentId)) {
      return { jobId, assessmentId, changed: false };
    }
    if ((await countApplications(tx, jobId)) > 0) {
      throw failure(
        'CONFLICT',
        'job_quiz_applications',
        'The job steps cannot change after experts have applied.',
      );
    }
    if (!MANAGED_STEPS.test(steps.map(({ kind }) => kind).join(','))) {
      throw failure(
        'CONFLICT',
        'job_not_quiz_job',
        'This job has steps the editor does not manage, so a quiz cannot be added here.',
      );
    }
    await attachToJob(tx, jobId, assessmentId);
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'assessment.reused',
      subjectType: 'assessment',
      subjectId: assessmentId,
      payload: { assessmentId, jobId },
    });
    return { jobId, assessmentId, changed: true };
  });
}

/** Stops the assessment being added to new jobs. Attempts and jobs that already have it keep it. */
export function archiveAssessment(deps: Deps, actorId: string, assessmentId: string) {
  return retryableTransaction(deps.db, async (tx) => {
    await lockActor(tx, actorId);
    const [assessment] = await tx
      .select({ id: assessments.id, status: assessments.status })
      .from(assessments)
      .where(eq(assessments.id, assessmentId))
      .for('update');
    if (assessment === undefined) {
      throw failure('NOT_FOUND', 'not_found', 'This assessment is unavailable.');
    }
    if (assessment.status === 'archived') return { assessmentId, changed: false };
    if (assessment.status !== 'active') {
      throw failure(
        'CONFLICT',
        'assessment_not_active',
        'Only a published, active assessment can be archived.',
      );
    }
    await tx
      .update(assessments)
      .set({ status: 'archived' })
      .where(eq(assessments.id, assessmentId));
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'assessment.archived',
      subjectType: 'assessment',
      subjectId: assessmentId,
      payload: { assessmentId },
    });
    return { assessmentId, changed: true };
  });
}
