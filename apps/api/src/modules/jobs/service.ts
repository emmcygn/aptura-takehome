import {
  applications,
  assessments,
  jobListingDetails,
  jobSteps,
  jobs,
  lockUserRows,
  newId,
  projects,
  users,
  type Db,
  type Job,
  type Tx,
} from '@aptura/db';
import type { JobStatus, ProjectStatus, StepKind } from '@aptura/db/enums';
import type { JobPay } from '@aptura/domain';
import { and, asc, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError, type AppErrorCode } from '../../core/errors/app-error.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import { visibleDefaultJob, visibleDefaultProject } from '../../core/demo-visibility.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { jobPay, readListingDetails } from '../../core/pipeline/listing.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events, JOB_FIELDS, type JobField } from './events.js';
import { isMinimumOnly, MAXIMUM_REQUIRED, payColumns, samePay } from './pay.js';
import { listAttachableQuizzes, lockQuizzes, readPublishedMinutes } from './quizzes.js';
import type { JobInput, JobUpdateInput } from './schemas.js';

type ServiceContext = Pick<Context, 'db' | 'env' | 'deadline'>;
type Reader = Db | Tx;

const WRITE_LIMIT: RateLimit = { name: 'jobs.write', limit: 120, windowSeconds: 15 * 60 };

const fail = (code: AppErrorCode, reason: string, message: string) =>
  new AppError({ code, reason, message });

export const notFound = () => fail('NOT_FOUND', 'not_found', 'This job is unavailable.');
export const staleState = () =>
  fail(
    'CONFLICT',
    'stale_state',
    'Someone changed this job after you opened it. Reload it, check the changes and try again.',
  );
const stepsLocked = () =>
  fail(
    'CONFLICT',
    'job_steps_locked',
    'Experts have already applied, so the project, steps, quizzes and their order can no longer change.',
  );
const stepsUnmanaged = () =>
  fail(
    'CONFLICT',
    'job_steps_unmanaged',
    'This job has steps this editor does not manage, so its project, steps and quizzes cannot change here.',
  );
const needsRequirement = () =>
  fail(
    'CONFLICT',
    'job_needs_requirement',
    'A published job needs at least one requirement or skill.',
  );

/** Steps the editor builds itself, with the minutes an expert is told they take. */
export const FIXED_KINDS = ['cv', 'details', 'identity', 'contract'] as const;
export type FixedKind = (typeof FIXED_KINDS)[number];
export const DEFAULT_ESTIMATES: Readonly<Record<FixedKind, number>> = {
  cv: 3,
  details: 5,
  identity: 5,
  contract: 10,
};
const isFixedKind = (kind: StepKind): kind is FixedKind =>
  (FIXED_KINDS as readonly string[]).includes(kind);

/** The minutes saved on a step, or its default if none, or a bad value, is saved. */
export function estimateOf(config: unknown, kind: FixedKind): number {
  if (typeof config === 'object' && config !== null && !Array.isArray(config)) {
    const saved = (config as Record<string, unknown>).estimatedMinutes;
    if (typeof saved === 'number' && Number.isInteger(saved) && saved >= 1 && saved <= 240) {
      return saved;
    }
  }
  return DEFAULT_ESTIMATES[kind];
}

const asObject = (config: unknown): Record<string, unknown> =>
  typeof config === 'object' && config !== null && !Array.isArray(config)
    ? { ...(config as Record<string, unknown>) }
    : {};

export interface StepView {
  id: string;
  position: number;
  kind: StepKind;
  assessmentId: string | null;
  config: unknown;
  assessmentKind: string | null;
  assessmentTitle: string | null;
  assessmentStatus: string | null;
}

async function readSteps(tx: Reader, jobId: string): Promise<StepView[]> {
  return tx
    .select({
      id: jobSteps.id,
      position: jobSteps.position,
      kind: jobSteps.kind,
      assessmentId: jobSteps.assessmentId,
      config: jobSteps.config,
      assessmentKind: assessments.kind,
      assessmentTitle: assessments.title,
      assessmentStatus: assessments.status,
    })
    .from(jobSteps)
    .leftJoin(assessments, eq(assessments.id, jobSteps.assessmentId))
    .where(eq(jobSteps.jobId, jobId))
    .orderBy(asc(jobSteps.position));
}

/**
 * True when the steps are exactly what the editor builds: cv, details, any quizzes,
 * identity, contract. These are also the only steps a published job can have.
 */
export function isManaged(steps: readonly Pick<StepView, 'kind' | 'assessmentKind'>[]): boolean {
  return (
    /^cv,details,(assessment,)*identity,contract$/.test(steps.map(({ kind }) => kind).join(',')) &&
    steps.every(({ kind, assessmentKind }) => kind !== 'assessment' || assessmentKind === 'quiz')
  );
}

const sameList = (a: readonly (string | null)[], b: readonly (string | null)[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const stepKey = (step: { kind: string; assessmentId: string | null }) =>
  `${step.kind}:${step.assessmentId ?? ''}`;

interface StepPlan {
  structureChanged: boolean;
  estimatesChanged: boolean;
  estimateUpdates: { id: string; config: Record<string, unknown> }[];
  replacement:
    { kind: StepKind; assessmentId: string | null; config: Record<string, unknown> }[] | null;
}

/** What saving would do to the steps. Writes nothing. */
function planSteps(
  existing: readonly StepView[],
  input: Pick<JobInput, 'assessmentIds' | 'estimates'>,
  fixedBy: 'applications' | 'unmanaged' | null,
): StepPlan {
  const estimateUpdates: StepPlan['estimateUpdates'] = [];
  const planEstimates = () => {
    for (const step of existing) {
      if (!isFixedKind(step.kind)) continue;
      const next = input.estimates[step.kind];
      if (next !== estimateOf(step.config, step.kind)) {
        estimateUpdates.push({
          id: step.id,
          config: { ...asObject(step.config), estimatedMinutes: next },
        });
      }
    }
  };
  const currentQuizIds = existing
    .filter(({ kind }) => kind === 'assessment')
    .map((s) => s.assessmentId);
  if (fixedBy !== null) {
    if (!sameList(currentQuizIds, input.assessmentIds)) {
      throw fixedBy === 'applications' ? stepsLocked() : stepsUnmanaged();
    }
    planEstimates();
    return {
      structureChanged: false,
      estimatesChanged: estimateUpdates.length > 0,
      estimateUpdates,
      replacement: null,
    };
  }
  const desired: { kind: StepKind; assessmentId: string | null }[] = [
    { kind: 'cv', assessmentId: null },
    { kind: 'details', assessmentId: null },
    ...input.assessmentIds.map((assessmentId) => ({ kind: 'assessment' as const, assessmentId })),
    { kind: 'identity', assessmentId: null },
    { kind: 'contract', assessmentId: null },
  ];
  if (sameList(existing.map(stepKey), desired.map(stepKey))) {
    planEstimates();
    return {
      structureChanged: false,
      estimatesChanged: estimateUpdates.length > 0,
      estimateUpdates,
      replacement: null,
    };
  }
  const before = new Map(existing.map((step) => [stepKey(step), step]));
  let estimatesChanged = false;
  const replacement = desired.map((step) => {
    const old = before.get(stepKey(step));
    const config = asObject(old?.config);
    if (isFixedKind(step.kind)) {
      const next = input.estimates[step.kind];
      if (old !== undefined && next !== estimateOf(old.config, step.kind)) estimatesChanged = true;
      config.estimatedMinutes = next;
    }
    return { ...step, config };
  });
  return { structureChanged: true, estimatesChanged, estimateUpdates: [], replacement };
}

async function writeSteps(tx: Tx, jobId: string, plan: StepPlan): Promise<void> {
  for (const update of plan.estimateUpdates) {
    await tx.update(jobSteps).set({ config: update.config }).where(eq(jobSteps.id, update.id));
  }
  if (plan.replacement === null) return;
  await tx.delete(jobSteps).where(eq(jobSteps.jobId, jobId));
  await tx.insert(jobSteps).values(
    plan.replacement.map((step, index) => ({
      id: newId(),
      jobId,
      position: index + 1,
      kind: step.kind,
      assessmentId: step.assessmentId,
      config: step.config,
    })),
  );
}

/** Locks the ops actor `FOR SHARE` and checks they are still an active ops user. */
async function lockOpsActor(tx: Tx, actorId: string): Promise<void> {
  await lockUserRows(tx, [], [], [actorId]);
  const [actor] = await tx
    .select({ role: users.role, status: users.status, anonymizedAt: users.anonymizedAt })
    .from(users)
    .where(eq(users.id, actorId));
  if (actor?.role !== 'ops' || actor.status !== 'active' || actor.anonymizedAt !== null) {
    throw fail('FORBIDDEN', 'ops_inactive', 'Your account cannot change jobs right now.');
  }
}

type ProjectRow = { id: string; status: ProjectStatus; name: string };

/** Locks projects `FOR SHARE` in ID order: a status change on one waits for us, and we wait for it. */
async function lockProjects(tx: Tx, ids: readonly string[]): Promise<Map<string, ProjectRow>> {
  const found = new Map<string, ProjectRow>();
  if (ids.length === 0) return found;
  const rows = await tx
    .select({ id: projects.id, status: projects.status, name: projects.name })
    .from(projects)
    .where(inArray(projects.id, [...ids]))
    .orderBy(asc(projects.id))
    .for('share');
  for (const row of rows) found.set(row.id, row);
  return found;
}

const projectUnavailable = () =>
  fail('CONFLICT', 'project_unavailable', 'Choose a project that is still running.');

function assertProjectUsable(project: ProjectRow | undefined, needActive: boolean): void {
  if (project === undefined) throw projectUnavailable();
  if (
    needActive ? project.status !== 'active' : ['archived', 'completed'].includes(project.status)
  ) {
    throw projectUnavailable();
  }
}

/** Raised when the job moved projects between the first read and the locks. */
class Restart extends Error {}

async function restartable<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await retryableTransaction(db, work);
    } catch (error) {
      if (!(error instanceof Restart) || attempt >= 4) throw error;
    }
  }
}

/**
 * Users, then projects (the job's own and any it moves to, in ID order), then the
 * job `FOR UPDATE`. That conflicts with the key-share an application insert takes
 * on its job, so nothing can start an application while the job is being changed.
 */
async function lockJob(
  tx: Tx,
  actorId: string,
  jobId: string,
  options: { lockProjects: boolean; alsoProjects?: readonly (string | null)[] },
): Promise<{ job: Job; projects: Map<string, ProjectRow> }> {
  await lockOpsActor(tx, actorId);
  const [peek] = await tx
    .select({ projectId: jobs.projectId })
    .from(jobs)
    .where(eq(jobs.id, jobId));
  if (peek === undefined) throw notFound();
  const wanted = options.lockProjects
    ? [...new Set([peek.projectId, ...(options.alsoProjects ?? [])])]
        .filter((id): id is string => id !== null)
        .sort()
    : [];
  const locked = await lockProjects(tx, wanted);
  const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for('update');
  if (job === undefined) throw notFound();
  if (options.lockProjects && job.projectId !== peek.projectId) throw new Restart();
  return { job, projects: locked };
}

async function countApplications(tx: Reader, jobId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(applications)
    .where(eq(applications.jobId, jobId));
  return row?.count ?? 0;
}

/** The publish issue for steps Stage A cannot run. Unlike the others it is a code, so screens can match it. */
export const UNSUPPORTED_STEPS = 'unsupported_steps';

const hasRequirement = (requirements: readonly string[], skills: readonly string[]) =>
  requirements.length > 0 || skills.length > 0;

/**
 * What still stops this job being published: plain words, or `UNSUPPORTED_STEPS`.
 * Empty means it can be. Each test's kind comes from `quizzes`, not `steps`, because
 * a publish reads `steps` before it locks the tests.
 */
export function publishIssues(input: {
  job: Pick<Job, 'title' | 'description' | 'skills' | 'projectId'>;
  requirements: readonly string[];
  project: ProjectRow | undefined;
  steps: readonly StepView[];
  quizzes: ReadonlyMap<
    string,
    { kind: string | null; status: string; estimatedMinutes: number | null }
  >;
}): string[] {
  const { job, requirements, project, steps, quizzes } = input;
  const issues: string[] = [];
  // No project means an evergreen talent-pool job, which is open all the time.
  if (job.projectId === null) {
    // Nothing to check.
  } else if (project === undefined) issues.push('The project no longer exists.');
  else if (project.status !== 'active') {
    issues.push(`The project "${project.name}" must be active. It is ${project.status}.`);
  }
  if (job.title.trim() === '') issues.push('Add a title.');
  if (job.description.trim() === '') issues.push('Add a description.');
  if (!hasRequirement(requirements, job.skills)) {
    issues.push('Add at least one requirement or skill.');
  }
  const current = steps.map(({ kind, assessmentId }) => ({
    kind,
    assessmentKind: assessmentId === null ? null : (quizzes.get(assessmentId)?.kind ?? null),
  }));
  if (!isManaged(current)) issues.push(UNSUPPORTED_STEPS);
  for (const step of steps) {
    if (step.assessmentId === null) continue;
    const quiz = quizzes.get(step.assessmentId);
    const title = step.assessmentTitle ?? 'A test';
    if (quiz?.status !== 'active') issues.push(`"${title}" is not active.`);
    else if (quiz.estimatedMinutes === null) issues.push(`"${title}" has no published version.`);
  }
  return issues;
}

const publishRefusal = (issues: readonly string[]) => {
  const sentences = issues.map((issue) =>
    issue === UNSUPPORTED_STEPS
      ? 'It has steps that are not supported yet. Only quiz jobs can be published.'
      : issue,
  );
  return fail(
    'PRECONDITION_FAILED',
    'job_not_publishable',
    `This job cannot be published yet. ${sentences.join(' ')}`,
  );
};

/** Checks quizzes being added: each must be an active quiz with a published version. */
async function checkNewQuizzes(
  tx: Tx,
  assessmentIds: readonly string[],
  existingIds: readonly (string | null)[],
): Promise<void> {
  const found = await lockQuizzes(tx, assessmentIds);
  for (const id of assessmentIds) {
    if (existingIds.includes(id)) continue;
    const quiz = found.get(id);
    if (quiz?.kind !== 'quiz' || quiz.status !== 'active' || quiz.estimatedMinutes === null) {
      throw fail(
        'CONFLICT',
        'quiz_unavailable',
        quiz === undefined
          ? 'One of the chosen quizzes no longer exists.'
          : `"${quiz.title}" cannot be added. Only active quizzes with a published version can be used.`,
      );
    }
  }
}

export async function createJob(
  ctx: ServiceContext,
  actorId: string,
  input: JobInput,
): Promise<{ jobId: string; revision: number }> {
  await consumeRateLimit(ctx, WRITE_LIMIT, [actorId]);
  checkRequestDeadline(ctx.deadline);
  return retryableTransaction(ctx.db, async (tx) => {
    await lockOpsActor(tx, actorId);
    // No project means an evergreen talent-pool job. Staffing still needs a real project.
    if (input.projectId !== null) {
      assertProjectUsable((await lockProjects(tx, [input.projectId])).get(input.projectId), false);
    }
    await checkNewQuizzes(tx, input.assessmentIds, []);
    const jobId = newId();
    await tx.insert(jobs).values({
      id: jobId,
      projectId: input.projectId,
      title: input.title,
      description: input.description,
      status: 'draft',
      skills: input.skills,
      domains: input.domains,
      expectedUnits: input.expectedUnits ?? null,
      ...payColumns(input.pay),
      createdBy: actorId,
    });
    await tx.insert(jobListingDetails).values({
      jobId,
      requirements: input.requirements,
      revision: 1,
    });
    const plan = planSteps([], input, null);
    await writeSteps(tx, jobId, plan);
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'job.created',
      subjectType: 'job',
      subjectId: jobId,
      payload: { projectId: input.projectId },
    });
    checkRequestDeadline(ctx.deadline);
    return { jobId, revision: 1 };
  }).catch(rethrowDatabaseError);
}

const sameTags = (a: readonly string[], b: readonly string[]) => sameList(a, b);

export async function updateJob(
  ctx: ServiceContext,
  actorId: string,
  request: { jobId: string; revision: number; input: JobUpdateInput },
): Promise<{ jobId: string; revision: number; changed: boolean }> {
  const { jobId, revision, input } = request;
  await consumeRateLimit(ctx, WRITE_LIMIT, [actorId]);
  checkRequestDeadline(ctx.deadline);
  return restartable(ctx.db, async (tx) => {
    const { job, projects: locked } = await lockJob(tx, actorId, jobId, {
      lockProjects: true,
      alsoProjects: [input.projectId],
    });
    const details = await readListingDetails(tx, jobId);
    if (details.revision !== revision) throw staleState();
    const steps = await readSteps(tx, jobId);
    const fixedBy =
      (await countApplications(tx, jobId)) > 0
        ? 'applications'
        : isManaged(steps)
          ? null
          : 'unmanaged';
    const projectChanged = input.projectId !== job.projectId;
    if (projectChanged) {
      if (fixedBy === 'applications') throw stepsLocked();
      if (fixedBy === 'unmanaged') throw stepsUnmanaged();
      // A job can keep having no project, but one with a project cannot lose it.
      assertProjectUsable(
        input.projectId === null ? undefined : locked.get(input.projectId),
        job.status === 'published',
      );
    }
    // Only what this edit takes away: a text fix must still save if other publish checks fail.
    if (
      job.status === 'published' &&
      hasRequirement(details.requirements, job.skills) &&
      !hasRequirement(input.requirements, input.skills)
    ) {
      throw needsRequirement();
    }
    const plan = planSteps(steps, input, fixedBy);
    if (plan.replacement !== null) {
      await checkNewQuizzes(
        tx,
        input.assessmentIds,
        steps.map((step) => step.assessmentId),
      );
    }
    const changes: Record<JobField, boolean> = {
      title: job.title !== input.title,
      description: job.description !== input.description,
      project: projectChanged,
      skills: !sameTags(job.skills, input.skills),
      domains: !sameTags(job.domains, input.domains),
      requirements: !sameList(details.requirements, input.requirements),
      pay: !samePay(jobPay(job), input.pay),
      steps: plan.structureChanged,
      estimates: plan.estimatesChanged,
      expected_units:
        input.expectedUnits !== undefined && job.expectedUnits !== input.expectedUnits,
    };
    // An older job can keep pay that is only a minimum, but no edit can set it.
    if (changes.pay && isMinimumOnly(input.pay)) {
      throw fail('BAD_REQUEST', 'invalid_input', MAXIMUM_REQUIRED);
    }
    const [firstChanged, ...otherChanged] = JOB_FIELDS.filter((field) => changes[field]);
    if (firstChanged === undefined) return { jobId, revision, changed: false };

    const next = revision + 1;
    await tx
      .update(jobs)
      .set({
        projectId: input.projectId,
        title: input.title,
        description: input.description,
        skills: input.skills,
        domains: input.domains,
        ...(input.expectedUnits === undefined ? {} : { expectedUnits: input.expectedUnits }),
        ...payColumns(input.pay),
      })
      .where(eq(jobs.id, jobId));
    await tx
      .insert(jobListingDetails)
      .values({ jobId, requirements: input.requirements, revision: next })
      .onConflictDoUpdate({
        target: jobListingDetails.jobId,
        set: { requirements: input.requirements, revision: next },
      });
    await writeSteps(tx, jobId, plan);
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'job.updated',
      subjectType: 'job',
      subjectId: jobId,
      payload: { changedFields: [firstChanged, ...otherChanged], revision: next, pay: input.pay },
    });
    checkRequestDeadline(ctx.deadline);
    return { jobId, revision: next, changed: true };
  }).catch(rethrowDatabaseError);
}

export async function publishJob(
  ctx: ServiceContext,
  actorId: string,
  request: { jobId: string; revision: number },
): Promise<{ jobId: string; status: 'published'; revision: number; changed: boolean }> {
  const { jobId, revision } = request;
  await consumeRateLimit(ctx, WRITE_LIMIT, [actorId]);
  checkRequestDeadline(ctx.deadline);
  return restartable(ctx.db, async (tx) => {
    const { job, projects: locked } = await lockJob(tx, actorId, jobId, { lockProjects: true });
    const details = await readListingDetails(tx, jobId);
    if (details.revision !== revision) throw staleState();
    if (job.status === 'published') {
      return { jobId, status: 'published' as const, revision, changed: false };
    }
    const steps = await readSteps(tx, jobId);
    const quizzes = await lockQuizzes(
      tx,
      steps.flatMap(({ assessmentId }) => (assessmentId === null ? [] : [assessmentId])),
    );
    const issues = publishIssues({
      job,
      requirements: details.requirements,
      project: job.projectId === null ? undefined : locked.get(job.projectId),
      steps,
      quizzes,
    });
    if (issues.length > 0) throw publishRefusal(issues);
    await tx
      .update(jobs)
      .set({
        status: 'published',
        publishedAt: sql`coalesce(${jobs.publishedAt}, clock_timestamp())`,
        closedAt: null,
      })
      .where(eq(jobs.id, jobId));
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'job.published',
      subjectType: 'job',
      subjectId: jobId,
      payload: { reopened: job.status === 'closed', revision, pay: jobPay(job) },
    });
    checkRequestDeadline(ctx.deadline);
    return { jobId, status: 'published' as const, revision, changed: true };
  }).catch(rethrowDatabaseError);
}

export async function closeJob(
  ctx: ServiceContext,
  actorId: string,
  jobId: string,
): Promise<{ jobId: string; status: 'closed'; changed: boolean }> {
  await consumeRateLimit(ctx, WRITE_LIMIT, [actorId]);
  checkRequestDeadline(ctx.deadline);
  return retryableTransaction(ctx.db, async (tx) => {
    const { job } = await lockJob(tx, actorId, jobId, { lockProjects: false });
    if (job.status === 'closed') return { jobId, status: 'closed' as const, changed: false };
    if (job.status !== 'published') {
      throw fail('CONFLICT', 'job_not_open', 'Only a published job can be closed.');
    }
    await tx
      .update(jobs)
      .set({ status: 'closed', closedAt: sql`clock_timestamp()` })
      .where(eq(jobs.id, jobId));
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'job.closed',
      subjectType: 'job',
      subjectId: jobId,
      payload: { cause: 'ops' },
    });
    checkRequestDeadline(ctx.deadline);
    return { jobId, status: 'closed' as const, changed: true };
  }).catch(rethrowDatabaseError);
}

/* ------------------------------ reads (ops only) ------------------------------ */

const CURSOR_TIME = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?[+-]\d\d(?::\d\d)?$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function encodeCursor(time: string, id: string): string {
  return Buffer.from(JSON.stringify([time, id])).toString('base64url');
}

function decodeCursor(cursor: string): { time: string; id: string } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      CURSOR_TIME.test(value[0]) &&
      UUID.test(value[1])
    ) {
      return { time: value[0], id: value[1] };
    }
  } catch {
    // Falls through to the error below.
  }
  throw fail(
    'BAD_REQUEST',
    'invalid_cursor',
    'This page of jobs is no longer available. Reload the list.',
  );
}

export interface OpsJobRow {
  id: string;
  title: string;
  status: JobStatus;
  project: { id: string; name: string } | null;
  pay: JobPay | null;
  revision: number;
  applicationCount: number;
  publishedAt: Date | null;
  updatedAt: Date;
}

/** Newest first. The cursor holds the full-precision timestamp as Postgres prints it. */
export async function listJobs(
  db: Db,
  input: { status?: JobStatus | undefined; cursor?: string | undefined; limit: number },
): Promise<{ items: OpsJobRow[]; nextCursor: string | null }> {
  const createdText = sql<string>`${jobs.createdAt}::text`;
  const after =
    input.cursor === undefined
      ? undefined
      : (() => {
          const { time, id } = decodeCursor(input.cursor);
          return or(
            lt(jobs.createdAt, sql`${time}::timestamptz`),
            and(eq(jobs.createdAt, sql`${time}::timestamptz`), lt(jobs.id, id)),
          );
        })();
  const rows = await db
    .select({
      job: jobs,
      createdText,
      projectName: projects.name,
      revision: sql<number>`coalesce(${jobListingDetails.revision}, 1)`,
      applicationCount: sql<number>`(select count(*)::int from applications where applications.job_id = ${jobs.id})`,
    })
    .from(jobs)
    .leftJoin(projects, eq(projects.id, jobs.projectId))
    .leftJoin(jobListingDetails, eq(jobListingDetails.jobId, jobs.id))
    .where(
      and(
        input.status === undefined ? undefined : eq(jobs.status, input.status),
        after,
        visibleDefaultJob,
        or(sql`${jobs.projectId} IS NULL`, visibleDefaultProject),
      ),
    )
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    items: page.map(({ job, projectName, revision, applicationCount }) => ({
      id: job.id,
      title: job.title,
      status: job.status,
      project:
        job.projectId === null
          ? null
          : { id: job.projectId, name: projectName ?? 'Unknown project' },
      pay: jobPay(job),
      revision,
      applicationCount,
      publishedAt: job.publishedAt,
      updatedAt: job.updatedAt,
    })),
    nextCursor:
      rows.length > input.limit && last !== undefined
        ? encodeCursor(last.createdText, last.job.id)
        : null,
  };
}

export interface OpsJobStep {
  position: number;
  kind: StepKind;
  assessmentId: string | null;
  title: string | null;
  estimatedMinutes: number;
  /** Minutes can be edited on the four fixed steps. */
  editable: boolean;
  /** An unpublished or inactive quiz. */
  problem: string | null;
}

/** Everything the editor needs. Read in one snapshot, so the revision matches what it shows. */
export async function readJobForOps(db: Db, jobId: string) {
  return db
    .transaction(
      async (tx) => {
        const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId));
        if (job === undefined) throw notFound();
        const details = await readListingDetails(tx, jobId);
        const steps = await readSteps(tx, jobId);
        const applicationCount = await countApplications(tx, jobId);
        const testIds = steps.flatMap(({ assessmentId }) =>
          assessmentId === null ? [] : [assessmentId],
        );
        const minutes = await readPublishedMinutes(tx, testIds);
        const quizState = new Map(
          steps.flatMap((step) =>
            step.assessmentId === null
              ? []
              : [
                  [
                    step.assessmentId,
                    {
                      kind: step.assessmentKind,
                      status: step.assessmentStatus ?? 'archived',
                      estimatedMinutes: minutes.get(step.assessmentId) ?? null,
                    },
                  ] as const,
                ],
          ),
        );
        const projectRows = await tx
          .select({ id: projects.id, name: projects.name, status: projects.status })
          .from(projects)
          .orderBy(asc(projects.name), asc(projects.id));
        const project = projectRows.find(({ id }) => id === job.projectId);
        const managed = isManaged(steps);
        const missing = publishIssues({
          job,
          requirements: details.requirements,
          project,
          steps,
          quizzes: quizState,
        });
        const viewSteps: OpsJobStep[] = steps.map((step) => {
          const quiz = step.assessmentId === null ? undefined : quizState.get(step.assessmentId);
          return {
            position: step.position,
            kind: step.kind,
            assessmentId: step.assessmentId,
            title: step.assessmentTitle,
            estimatedMinutes: isFixedKind(step.kind)
              ? estimateOf(step.config, step.kind)
              : (quiz?.estimatedMinutes ?? 15),
            editable: isFixedKind(step.kind),
            problem:
              step.assessmentId === null
                ? null
                : quiz?.status !== 'active'
                  ? 'This test is not active.'
                  : quiz.estimatedMinutes === null
                    ? 'This test has no published version.'
                    : null,
          };
        });
        return {
          job: {
            id: job.id,
            title: job.title,
            description: job.description,
            status: job.status,
            projectId: job.projectId,
            requirements: [...details.requirements],
            skills: job.skills,
            domains: job.domains,
            expectedUnits: job.expectedUnits,
            pay: jobPay(job),
            revision: details.revision,
            publishedAt: job.publishedAt,
            closedAt: job.closedAt,
            updatedAt: job.updatedAt,
          },
          applicationCount,
          steps: viewSteps,
          estimates: {
            cv: estimateOf(steps.find(({ kind }) => kind === 'cv')?.config, 'cv'),
            details: estimateOf(steps.find(({ kind }) => kind === 'details')?.config, 'details'),
            identity: estimateOf(steps.find(({ kind }) => kind === 'identity')?.config, 'identity'),
            contract: estimateOf(steps.find(({ kind }) => kind === 'contract')?.config, 'contract'),
          },
          assessmentIds: steps.flatMap(({ kind, assessmentId }) =>
            kind === 'assessment' && assessmentId !== null ? [assessmentId] : [],
          ),
          structure: {
            locked: applicationCount > 0 || !managed,
            reason:
              applicationCount > 0
                ? ('applications' as const)
                : !managed
                  ? ('unmanaged' as const)
                  : null,
          },
          missing,
          /** False when closing the job is permanent. Anything else in `missing` can be fixed. */
          canReopen: managed,
          projects: projectRows.map((row) => ({
            ...row,
            selectable: !['archived', 'completed'].includes(row.status),
          })),
          quizzes: await listAttachableQuizzes(tx),
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    )
    .catch(rethrowDatabaseError);
}

/** What a new job can choose from: the projects, and the quizzes that can be added. */
export async function readJobOptions(db: Db) {
  const projectRows = await db
    .select({ id: projects.id, name: projects.name, status: projects.status })
    .from(projects)
    .orderBy(asc(projects.name), asc(projects.id));
  return {
    projects: projectRows.map((row) => ({
      ...row,
      selectable: !['archived', 'completed'].includes(row.status),
    })),
    quizzes: await listAttachableQuizzes(db),
  };
}
