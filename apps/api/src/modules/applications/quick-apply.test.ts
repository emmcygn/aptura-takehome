import {
  applications,
  applicationSteps,
  assessments,
  events,
  expertProfiles,
  files,
  identityVerifications,
  jobs,
  jobSteps,
  newId,
  projects,
} from '@aptura/db';
import { and, asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  makeAssessment,
  makeJob,
  makeJobStep,
  makeProject,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { createTestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { quickApply, readQuickApplyStatus } from './quick-apply.js';

const database = useTestDatabase();
const DAY = 86_400_000;

async function world(
  options: { cv?: boolean; details?: boolean; identity?: 'approved' | 'rejected' | 'expired' } = {},
) {
  const db = database.db;
  const ops = await makeUser(db, 'ops');
  const expert = await makeUser(db, 'expert');
  const project = await makeProject(db, ops.id);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  const quiz = await makeAssessment(db, ops.id);
  await db
    .update(assessments)
    .set({ status: 'active' })
    .where(eq(assessments.id, quiz.assessment.id));
  const job = await makeJob(db, ops.id, project.id);
  await makeJobStep(db, job.id, 1, 'cv');
  await makeJobStep(db, job.id, 2, 'details');
  const quizStep = await makeJobStep(db, job.id, 3, 'assessment', quiz.assessment.id);
  await db
    .update(jobs)
    .set({
      status: 'published',
      publishedAt: new Date(),
      rateMinMinor: 100,
      rateCurrency: 'GBP',
      rateUnit: 'hour',
    })
    .where(eq(jobs.id, job.id));

  let cvFileId: string | null = null;
  if (options.cv !== false) {
    cvFileId = newId();
    await db.insert(files).values({
      id: cvFileId,
      ownerUserId: expert.id,
      kind: 'cv',
      storageKey: `test/${cvFileId}`,
      contentType: 'text/plain',
      sizeBytes: 2,
      uploadedAt: new Date(),
      checkedAt: new Date(),
    });
  }
  await db
    .update(expertProfiles)
    .set({
      cvFileId,
      legalName: options.details === false ? null : 'Ada Lovelace',
      phone: options.details === false ? null : '+442079460958',
      countryCode: options.details === false ? null : 'GB',
      timezone: options.details === false ? null : 'Europe/London',
      weeklyHoursAvailable: options.details === false ? null : 10,
      detailsCompletedAt: options.details === false ? null : new Date(),
      headline: options.details === false ? null : 'Clinical pharmacologist',
      domains: options.details === false ? [] : ['healthcare'],
    })
    .where(eq(expertProfiles.userId, expert.id));
  if (options.identity !== undefined) {
    const completedAt = new Date(Date.now() - DAY);
    await db.insert(identityVerifications).values({
      expertId: expert.id,
      provider: 'test',
      providerReference: newId(),
      status: options.identity === 'rejected' ? 'rejected' : 'approved',
      completedAt,
      expiresAt:
        options.identity === 'expired' ? new Date(Date.now() - 1_000) : new Date(Date.now() + DAY),
    });
  }
  const target = createTestApp(db);
  return {
    db,
    expert,
    project,
    job,
    quizStep,
    status: () => readQuickApplyStatus(target.deps, expert.id, job.id),
    apply: (revision = 1) => quickApply(target.deps, expert.id, { jobId: job.id, revision }),
  };
}

async function reasonOf(work: Promise<unknown>) {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error && 'reason' in error) return error.reason;
    throw error;
  }
  throw new Error('Expected quick apply to be refused');
}

describe('quick apply', () => {
  it('submits the saved profile, records one-click events and opens the quiz', async () => {
    const made = await world({ identity: 'approved' });
    const reply = await made.apply();
    expect(reply.status).toBe('in_assessment');
    const [application] = await made.db
      .select()
      .from(applications)
      .where(eq(applications.id, reply.applicationId));
    expect(application).toMatchObject({ status: 'in_assessment', expertId: made.expert.id });
    const [quiz] = await made.db
      .select({ status: applicationSteps.status })
      .from(applicationSteps)
      .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
      .where(
        and(
          eq(applicationSteps.applicationId, reply.applicationId),
          eq(jobSteps.id, made.quizStep.id),
        ),
      );
    expect(quiz?.status).toBe('available');
    const savedEvents = await made.db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(eq(events.subjectId, reply.applicationId))
      .orderBy(asc(events.id));
    expect(savedEvents.map(({ type }) => type)).toContain('application.created');
    expect(savedEvents).toContainEqual(
      expect.objectContaining({
        type: 'application.submitted',
        payload: expect.objectContaining({ oneClick: true }),
      }),
    );
  });

  it('refuses a closed job', async () => {
    const made = await world({ identity: 'approved' });
    await made.db
      .update(jobs)
      .set({ status: 'closed', closedAt: new Date() })
      .where(eq(jobs.id, made.job.id));
    expect(await reasonOf(made.apply())).toBe('job_closed');
  });

  it('refuses an expert who already applied', async () => {
    const made = await world({ identity: 'approved' });
    await made.apply();
    expect(await reasonOf(made.apply())).toBe('already_applied');
  });

  it.each([
    [{ cv: false, identity: 'approved' as const }, 'steps_unfinished'],
    [{ details: false, identity: 'approved' as const }, 'steps_unfinished'],
  ])('refuses an incomplete saved profile', async (options, reason) => {
    const made = await world(options);
    expect(await reasonOf(made.apply())).toBe(reason);
  });

  it.each([undefined, 'rejected', 'expired'] as const)(
    'refuses %s identity proof',
    async (identity) => {
      const made = await world(identity === undefined ? {} : { identity });
      expect(await reasonOf(made.apply())).toBe('identity_required');
    },
  );

  it('refuses a stale listing revision', async () => {
    const made = await world({ identity: 'approved' });
    expect(await reasonOf(made.apply(999))).toBe('job_changed');
  });

  it('refuses a blocked pool', async () => {
    const made = await world({ identity: 'approved' });
    await made.db
      .update(expertProfiles)
      .set({ poolStatus: 'blocked' })
      .where(eq(expertProfiles.userId, made.expert.id));
    expect(await reasonOf(made.apply())).toBe('account_blocked');
  });

  it('offers one click only when every saved proof is current, and not after applying', async () => {
    const missing = await world({});
    expect(await missing.status()).toEqual({ available: false, reason: 'identity_required' });
    const ready = await world({ identity: 'approved' });
    expect(await ready.status()).toEqual({ available: true, reason: null });
    await ready.apply();
    expect(await ready.status()).toEqual({ available: false, reason: 'already_applied' });
  });

  it('uses the guided setup rule: no headline or field means the setup is not finished', async () => {
    const made = await world({ identity: 'approved' });
    await made.db
      .update(expertProfiles)
      .set({ domains: [] })
      .where(eq(expertProfiles.userId, made.expert.id));
    expect(await made.status()).toEqual({ available: false, reason: 'details_incomplete' });
    expect(await reasonOf(made.apply())).toBe('steps_unfinished');
    await made.db
      .update(expertProfiles)
      .set({ domains: ['healthcare'], headline: '  ' })
      .where(eq(expertProfiles.userId, made.expert.id));
    expect(await made.status()).toEqual({ available: false, reason: 'details_incomplete' });
  });
});
