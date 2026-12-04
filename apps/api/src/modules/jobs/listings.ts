import {
  applications,
  assessmentAttempts,
  assessmentTimestampText,
  assessmentVersions,
  assessments,
  expertProfiles,
  jobListingDetails,
  jobs,
  jobSteps,
  projects,
  users,
  type Db,
  type StepKind,
  type Tx,
} from '@aptura/db';
import type { JobPay } from '@aptura/domain';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';
import { jobPay, readListingDetails } from '../../core/pipeline/listing.js';
import { estimateJobMinor } from './estimate.js';
import { visibleDefaultJob, visibleDefaultProject } from '../../core/demo-visibility.js';

/** Microseconds, exactly as the database saved them. A `Date` would lose some. */
const exactTime = z.iso
  .datetime({ precision: 6 })
  .refine((value) => !value.startsWith('0000'), 'Invalid time');

export const listJobsInput = z.strictObject({
  cursor: z.strictObject({ publishedAt: exactTime, id: z.uuid() }).optional(),
  limit: z.int().min(1).max(50).default(20),
});
type ListJobsInput = z.output<typeof listJobsInput>;

export interface ListingStep {
  id: string;
  kind: StepKind;
  title: string | null;
  minutes: number;
}

export type ApplyMode = 'start' | 'continue' | 'applied' | 'paused' | 'closed' | 'blocked';

const DEFAULT_MINUTES = { cv: 3, details: 5, identity: 5, contract: 10 } as const;
const UNTIMED_TEST_MINUTES = 15;
const stepConfig = z.object({ estimatedMinutes: z.int().min(1).max(240) });

/** Each job's steps in order. A test uses the version this expert has open, or the latest one. */
async function readListingSteps(
  db: Db | Tx,
  expertId: string,
  jobIds: readonly string[],
): Promise<ReadonlyMap<string, readonly ListingStep[]>> {
  const byJob = new Map<string, ListingStep[]>(jobIds.map((id) => [id, []]));
  if (jobIds.length === 0) return byJob;
  const rows = await db
    .select({
      id: jobSteps.id,
      jobId: jobSteps.jobId,
      kind: jobSteps.kind,
      assessmentId: jobSteps.assessmentId,
      config: jobSteps.config,
      title: assessments.title,
    })
    .from(jobSteps)
    .leftJoin(assessments, eq(assessments.id, jobSteps.assessmentId))
    .where(inArray(jobSteps.jobId, jobIds))
    .orderBy(asc(jobSteps.jobId), asc(jobSteps.position));
  const testIds = [
    ...new Set(rows.flatMap(({ assessmentId }) => (assessmentId === null ? [] : [assessmentId]))),
  ];
  const seconds = new Map<string, number | null>();
  if (testIds.length > 0) {
    const latest = await db
      .selectDistinctOn([assessmentVersions.assessmentId], {
        assessmentId: assessmentVersions.assessmentId,
        seconds: assessmentVersions.timeLimitSeconds,
      })
      .from(assessmentVersions)
      .where(
        and(
          inArray(assessmentVersions.assessmentId, testIds),
          isNotNull(assessmentVersions.publishedAt),
        ),
      )
      .orderBy(asc(assessmentVersions.assessmentId), desc(assessmentVersions.version));
    const open = await db
      .select({
        assessmentId: assessmentAttempts.assessmentId,
        seconds: assessmentVersions.timeLimitSeconds,
      })
      .from(assessmentAttempts)
      .innerJoin(
        assessmentVersions,
        eq(assessmentVersions.id, assessmentAttempts.assessmentVersionId),
      )
      .where(
        and(
          eq(assessmentAttempts.expertId, expertId),
          eq(assessmentAttempts.status, 'in_progress'),
          inArray(assessmentAttempts.assessmentId, testIds),
        ),
      );
    for (const row of [...latest, ...open]) seconds.set(row.assessmentId, row.seconds);
  }
  for (const { id, jobId, kind, assessmentId, config, title } of rows) {
    let minutes: number;
    if (kind === 'assessment' || kind === 'project_test') {
      const limit = assessmentId === null ? null : (seconds.get(assessmentId) ?? null);
      minutes = limit === null ? UNTIMED_TEST_MINUTES : Math.ceil(limit / 60);
    } else {
      const saved = stepConfig.safeParse(config);
      minutes = saved.success ? saved.data.estimatedMinutes : DEFAULT_MINUTES[kind];
    }
    byJob.get(jobId)?.push({ id, kind, title, minutes });
  }
  return byJob;
}

const totalMinutes = (steps: readonly ListingStep[]) =>
  steps.reduce((total, { minutes }) => total + minutes, 0);

/** Jobs anyone can apply to now, newest first. */
export async function listJobs(db: Db, expertId: string, { cursor, limit }: ListJobsInput) {
  return db.transaction(
    async (tx) => {
      const rows = await tx
        .select({
          job: jobs,
          requirements: jobListingDetails.requirements,
          projectEndsOn: projects.endsOn,
          targetPassRatePct: projects.targetPassRatePct,
          publishedAt: assessmentTimestampText<string>(jobs.publishedAt),
        })
        .from(jobs)
        .leftJoin(projects, eq(projects.id, jobs.projectId))
        .leftJoin(jobListingDetails, eq(jobListingDetails.jobId, jobs.id))
        .where(
          and(
            eq(jobs.status, 'published'),
            visibleDefaultJob,
            or(isNull(jobs.projectId), visibleDefaultProject),
            or(isNull(jobs.projectId), eq(projects.status, 'active')),
            cursor === undefined
              ? undefined
              : sql`(${jobs.publishedAt}, ${jobs.id}) < (${cursor.publishedAt}::timestamptz, ${cursor.id}::uuid)`,
          ),
        )
        .orderBy(desc(jobs.publishedAt), desc(jobs.id))
        .limit(limit + 1);
      const [profile] = await tx
        .select({ weeklyHours: expertProfiles.weeklyHoursAvailable })
        .from(expertProfiles)
        .where(eq(expertProfiles.userId, expertId));
      const page = rows.slice(0, limit);
      const steps = await readListingSteps(
        tx,
        expertId,
        page.map(({ job }) => job.id),
      );
      const last = page.at(-1);
      return {
        jobs: page.map(({ job, requirements, projectEndsOn, targetPassRatePct }) => {
          const estimateMinor = estimateJobMinor({
            rateMinor: job.rateMaxMinor,
            rateUnit: job.rateUnit,
            expectedUnits: job.expectedUnits,
            weeklyHoursAvailable: profile?.weeklyHours ?? null,
            projectEndsOn,
          });
          return {
            id: job.id,
            title: job.title,
            requirements: requirements ?? [],
            skills: job.skills,
            pay: jobPay(job),
            totalMinutes: totalMinutes(steps.get(job.id) ?? []),
            targetPassRatePct,
            expectedUnits: job.expectedUnits,
            estimateMinor,
            estimateCurrency: estimateMinor === null ? null : job.rateCurrency,
          };
        }),
        nextCursor:
          rows.length > limit && last !== undefined
            ? { publishedAt: last.publishedAt, id: last.job.id }
            : null,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export interface JobDetails {
  id: string;
  title: string;
  description: string;
  requirements: readonly string[];
  skills: readonly string[];
  domains: readonly string[];
  pay: JobPay | null;
  revision: number;
  steps: readonly ListingStep[];
  totalMinutes: number;
  apply: { mode: ApplyMode; applicationId: string | null };
  /** They can still apply, but can't start a quiz until ops makes them active. */
  accountPaused: boolean;
  targetPassRatePct: number | null;
  expectedUnits: number | null;
  estimateMinor: number | null;
  estimateCurrency: string | null;
}

/**
 * One listing, in one snapshot, so the revision always matches the terms
 * shown. Someone with an application can still see it once it closes or pauses.
 */
export async function getJob(db: Db, expertId: string, jobId: string): Promise<JobDetails> {
  return db.transaction(
    async (tx) => {
      const [row] = await tx
        .select({
          job: jobs,
          projectStatus: projects.status,
          applicationId: applications.id,
          applicationStatus: applications.status,
          projectEndsOn: projects.endsOn,
          targetPassRatePct: projects.targetPassRatePct,
        })
        .from(jobs)
        .leftJoin(projects, eq(projects.id, jobs.projectId))
        .leftJoin(
          applications,
          and(eq(applications.jobId, jobs.id), eq(applications.expertId, expertId)),
        )
        .where(eq(jobs.id, jobId));
      const isOpen =
        row?.job.status === 'published' &&
        (row.job.projectId === null || row.projectStatus === 'active');
      if (
        row === undefined ||
        row.job.status === 'draft' ||
        (!isOpen && row.applicationId === null)
      ) {
        throw new AppError({
          code: 'NOT_FOUND',
          reason: 'not_found',
          message: 'This job is unavailable.',
        });
      }
      const [account] = await tx
        .select({
          status: users.status,
          pool: expertProfiles.poolStatus,
          weeklyHours: expertProfiles.weeklyHoursAvailable,
        })
        .from(users)
        .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
        .where(eq(users.id, expertId));
      let mode: ApplyMode;
      if (row.applicationStatus !== null && row.applicationStatus !== 'draft') mode = 'applied';
      else if (
        row.job.status === 'closed' ||
        row.projectStatus === 'completed' ||
        row.projectStatus === 'archived'
      )
        mode = 'closed';
      else if (!isOpen) mode = 'paused';
      else if (account?.status !== 'active' || account.pool === 'blocked') mode = 'blocked';
      else mode = row.applicationId === null ? 'start' : 'continue';

      const { job } = row;
      const listing = await readListingDetails(tx, job.id);
      const estimateMinor = estimateJobMinor({
        rateMinor: job.rateMaxMinor,
        rateUnit: job.rateUnit,
        expectedUnits: job.expectedUnits,
        weeklyHoursAvailable: account?.weeklyHours ?? null,
        projectEndsOn: row.projectEndsOn,
      });
      const steps = (await readListingSteps(tx, expertId, [job.id])).get(job.id) ?? [];
      return {
        id: job.id,
        title: job.title,
        description: job.description,
        requirements: listing.requirements,
        skills: job.skills,
        domains: job.domains,
        pay: jobPay(job),
        revision: listing.revision,
        steps,
        totalMinutes: totalMinutes(steps),
        apply: { mode, applicationId: row.applicationId },
        accountPaused: account?.pool === 'paused',
        targetPassRatePct: row.targetPassRatePct,
        expectedUnits: job.expectedUnits,
        estimateMinor,
        estimateCurrency: estimateMinor === null ? null : job.rateCurrency,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
