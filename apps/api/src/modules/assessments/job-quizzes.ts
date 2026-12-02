import {
  applications,
  assessmentAttempts,
  assessments,
  assessmentVersions,
  jobQuizzes,
  jobs,
  jobSteps,
  lockUserRows,
  newId,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';
import {
  readJobQuizDraft,
  toDraftEnvelope,
  toPublishedContent,
  validateJobQuiz,
  type JobQuizDraftInput,
} from './job-quiz-content.js';

type Deps = Pick<Context, 'db'>;

const failure = (
  code: 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT' | 'PRECONDITION_FAILED',
  reason: string,
  message: string,
) => new AppError({ code, reason, message });
const notFound = () => failure('NOT_FOUND', 'not_found', 'This job quiz is unavailable.');

export async function lockActor(tx: Tx, actorId: string) {
  await lockUserRows(tx, [], [], [actorId]);
  const [actor] = await tx
    .select({ role: users.role, status: users.status, anonymizedAt: users.anonymizedAt })
    .from(users)
    .where(eq(users.id, actorId));
  if (actor?.role !== 'ops' || actor.status !== 'active' || actor.anonymizedAt !== null) {
    throw failure('FORBIDDEN', 'ops_inactive', 'Your account cannot change quizzes right now.');
  }
}

export async function lockJob(tx: Tx, actorId: string, jobId: string) {
  await lockActor(tx, actorId);
  const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for('update');
  if (job === undefined) throw notFound();
  return job;
}

async function readLink(tx: Db | Tx, jobId: string) {
  const [row] = await tx
    .select({ id: jobQuizzes.id, assessmentId: jobQuizzes.assessmentId })
    .from(jobQuizzes)
    .where(eq(jobQuizzes.jobId, jobId));
  return row;
}

export async function countApplications(tx: Tx, jobId: string) {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(applications)
    .where(eq(applications.jobId, jobId));
  return row?.count ?? 0;
}

function viewOf(
  assessment: { id: string; title: string; status: string },
  version: typeof assessmentVersions.$inferSelect,
) {
  const draft = readJobQuizDraft(version.content);
  if (draft === null) throw notFound();
  return {
    assessmentId: assessment.id,
    versionId: version.id,
    version: version.version,
    title: draft.title ?? assessment.title,
    passMark: Number(version.passScore),
    holdForReview: version.holdResultsForReview,
    questions: draft.questions,
    publishedAt: version.publishedAt,
    assessmentStatus: assessment.status,
  };
}

export async function getJobQuiz(db: Db, jobId: string) {
  return db.transaction(
    async (tx) => {
      const [job] = await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, jobId));
      if (job === undefined) throw notFound();
      const link = await readLink(tx, jobId);
      if (link === undefined) return { jobId, quiz: null };
      const [assessment] = await tx
        .select({ id: assessments.id, title: assessments.title, status: assessments.status })
        .from(assessments)
        .where(eq(assessments.id, link.assessmentId));
      if (assessment === undefined) throw notFound();
      const versions = await tx
        .select()
        .from(assessmentVersions)
        .where(eq(assessmentVersions.assessmentId, assessment.id))
        .orderBy(desc(assessmentVersions.version));
      const draft = versions.find((version) => version.publishedAt === null) ?? null;
      const published = versions.find((version) => version.publishedAt !== null) ?? null;
      return {
        jobId,
        quiz: {
          assessmentId: assessment.id,
          draft: draft === null ? null : viewOf(assessment, draft),
          published: published === null ? null : viewOf(assessment, published),
        },
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export function createJobQuizDraft(
  deps: Deps,
  actorId: string,
  jobId: string,
  input: JobQuizDraftInput,
) {
  return retryableTransaction(deps.db, async (tx) => {
    await lockJob(tx, actorId, jobId);
    if ((await readLink(tx, jobId)) !== undefined) {
      throw failure('CONFLICT', 'job_quiz_exists', 'This job already has a custom quiz.');
    }
    if ((await countApplications(tx, jobId)) > 0) {
      throw failure(
        'CONFLICT',
        'job_quiz_applications',
        'A custom quiz cannot be added after experts have applied.',
      );
    }
    const assessmentId = newId();
    const versionId = newId();
    await tx.insert(assessments).values({
      id: assessmentId,
      kind: 'quiz',
      title: input.title,
      status: 'draft',
      createdBy: actorId,
    });
    await tx.insert(assessmentVersions).values({
      id: versionId,
      assessmentId,
      version: 1,
      content: toDraftEnvelope(input),
      passScore: input.passMark,
      maxAttempts: 1,
      retakeCooldownHours: 72,
      timeLimitSeconds: 900,
      resultValidDays: 365,
      // A person checks every fail before the expert is told (compliance C6).
      holdResultsForReview: input.holdForReview ?? true,
      createdBy: actorId,
    });
    await tx.insert(jobQuizzes).values({ jobId, assessmentId });
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'job_quiz.created',
      subjectType: 'assessment',
      subjectId: assessmentId,
      payload: { assessmentId, jobId, versionId },
    });
    return { jobId, assessmentId, versionId, version: 1 };
  });
}

async function lockVersion(tx: Tx, jobId: string, versionId: string) {
  const link = await readLink(tx, jobId);
  if (link === undefined) throw notFound();
  await tx
    .select({ id: assessments.id })
    .from(assessments)
    .where(eq(assessments.id, link.assessmentId))
    .for('update');
  const [version] = await tx
    .select()
    .from(assessmentVersions)
    .where(
      and(
        eq(assessmentVersions.id, versionId),
        eq(assessmentVersions.assessmentId, link.assessmentId),
      ),
    )
    .for('update');
  if (version === undefined) throw notFound();
  return { link, version };
}

export function updateJobQuizDraft(
  deps: Deps,
  actorId: string,
  jobId: string,
  versionId: string,
  input: JobQuizDraftInput,
) {
  return retryableTransaction(deps.db, async (tx) => {
    await lockJob(tx, actorId, jobId);
    const { version } = await lockVersion(tx, jobId, versionId);
    if (version.publishedAt !== null) {
      const [attempt] = await tx
        .select({ id: assessmentAttempts.id })
        .from(assessmentAttempts)
        .where(eq(assessmentAttempts.assessmentVersionId, version.id))
        .limit(1);
      throw failure(
        'CONFLICT',
        attempt === undefined ? 'job_quiz_published' : 'job_quiz_attempted',
        attempt === undefined
          ? 'Published quizzes cannot be edited. Create a new version instead.'
          : 'Experts have started this quiz. Create a new version instead.',
      );
    }
    await tx
      .update(assessmentVersions)
      .set({
        content: toDraftEnvelope(input),
        passScore: input.passMark,
        holdResultsForReview: input.holdForReview ?? version.holdResultsForReview,
      })
      .where(eq(assessmentVersions.id, version.id));
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'job_quiz.updated',
      subjectType: 'assessment',
      subjectId: version.assessmentId,
      payload: { assessmentId: version.assessmentId, jobId, versionId: version.id },
    });
    return {
      jobId,
      assessmentId: version.assessmentId,
      versionId: version.id,
      version: version.version,
    };
  });
}

export function createJobQuizVersion(
  deps: Deps,
  actorId: string,
  jobId: string,
  fromVersionId: string,
) {
  return retryableTransaction(deps.db, async (tx) => {
    await lockJob(tx, actorId, jobId);
    const { link, version: source } = await lockVersion(tx, jobId, fromVersionId);
    const [open] = await tx
      .select({ id: assessmentVersions.id })
      .from(assessmentVersions)
      .where(
        and(
          eq(assessmentVersions.assessmentId, link.assessmentId),
          sql`${assessmentVersions.publishedAt} IS NULL`,
        ),
      )
      .limit(1);
    if (open !== undefined) {
      throw failure('CONFLICT', 'job_quiz_draft_exists', 'Finish the existing draft first.');
    }
    const copied = readJobQuizDraft(source.content);
    if (copied === null) throw notFound();
    const [latest] = await tx
      .select({ version: assessmentVersions.version })
      .from(assessmentVersions)
      .where(eq(assessmentVersions.assessmentId, link.assessmentId))
      .orderBy(desc(assessmentVersions.version))
      .limit(1);
    const next = (latest?.version ?? 0) + 1;
    const versionId = newId();
    await tx.insert(assessmentVersions).values({
      id: versionId,
      assessmentId: link.assessmentId,
      version: next,
      content: toDraftEnvelope({
        title: copied.title ?? 'Job quiz',
        passMark: Number(source.passScore),
        questions: copied.questions,
      }),
      passScore: source.passScore,
      maxAttempts: source.maxAttempts,
      retakeCooldownHours: source.retakeCooldownHours,
      timeLimitSeconds: source.timeLimitSeconds,
      resultValidDays: source.resultValidDays,
      holdResultsForReview: source.holdResultsForReview,
      createdBy: actorId,
    });
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'job_quiz.versioned',
      subjectType: 'assessment',
      subjectId: link.assessmentId,
      payload: { assessmentId: link.assessmentId, jobId, versionId },
    });
    return { jobId, assessmentId: link.assessmentId, versionId, version: next };
  });
}

export async function attachToJob(tx: Tx, jobId: string, assessmentId: string) {
  const steps = await tx
    .select()
    .from(jobSteps)
    .where(eq(jobSteps.jobId, jobId))
    .orderBy(asc(jobSteps.position));
  if (steps.some((step) => step.kind === 'assessment' && step.assessmentId === assessmentId))
    return;
  if ((await countApplications(tx, jobId)) > 0) {
    throw failure(
      'CONFLICT',
      'job_quiz_applications',
      'The job steps cannot change after experts have applied.',
    );
  }
  const remaining = steps.filter((step) => step.kind !== 'assessment');
  const beforeIdentity = remaining.findIndex((step) => step.kind === 'identity');
  const insertion = beforeIdentity < 0 ? remaining.length : beforeIdentity;
  const desired = [
    ...remaining.slice(0, insertion),
    { id: newId(), jobId, position: 0, kind: 'assessment' as const, assessmentId, config: {} },
    ...remaining.slice(insertion),
  ];
  await tx.delete(jobSteps).where(eq(jobSteps.jobId, jobId));
  if (desired.length > 0) {
    await tx.insert(jobSteps).values(
      desired.map((step, index) => ({
        id: newId(),
        jobId,
        position: index + 1,
        kind: step.kind,
        assessmentId: step.assessmentId,
        config: step.config,
      })),
    );
  }
}

export function publishJobQuiz(deps: Deps, actorId: string, jobId: string, versionId: string) {
  return retryableTransaction(deps.db, async (tx) => {
    await lockJob(tx, actorId, jobId);
    const { link, version } = await lockVersion(tx, jobId, versionId);
    if (version.publishedAt !== null) {
      return { jobId, assessmentId: link.assessmentId, versionId, changed: false };
    }
    const draft = readJobQuizDraft(version.content);
    if (draft === null) throw notFound();
    const input = {
      title: draft.title ?? 'Job quiz',
      passMark: Number(version.passScore),
      questions: draft.questions,
    };
    const [owner] = await tx
      .select({ status: assessments.status })
      .from(assessments)
      .where(eq(assessments.id, link.assessmentId));
    if (owner?.status === 'archived') {
      throw failure(
        'CONFLICT',
        'assessment_archived',
        'This quiz is archived, so it cannot be published.',
      );
    }
    const issues = validateJobQuiz(input.questions);
    const content = toPublishedContent(input);
    if (content === null || issues.length > 0) {
      throw failure(
        'PRECONDITION_FAILED',
        'job_quiz_invalid',
        `The quiz cannot be published: ${issues.join(', ')}.`,
      );
    }
    await tx
      .update(assessments)
      .set({ title: input.title, status: 'active' })
      .where(eq(assessments.id, link.assessmentId));
    await tx
      .update(assessmentVersions)
      .set({ content, publishedAt: sql`clock_timestamp()` })
      .where(eq(assessmentVersions.id, version.id));
    await attachToJob(tx, jobId, link.assessmentId);
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'job_quiz.published',
      subjectType: 'assessment',
      subjectId: link.assessmentId,
      payload: { assessmentId: link.assessmentId, jobId, versionId },
    });
    return { jobId, assessmentId: link.assessmentId, versionId, changed: true };
  });
}
