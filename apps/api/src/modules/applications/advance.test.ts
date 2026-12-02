import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentTimestampText,
  assessmentVersions,
  contracts,
  events,
  expertProfiles,
  expertStepResults,
  files,
  identityVerifications,
  jobs,
  lockUserRows,
  newId,
  offers,
  outboxMessages,
  projectConsents,
  projects,
  projectStaffingState,
  projectTestRequirements,
  providerOperations,
  type ApplicationStatus,
  type JobStep,
  type StepKind,
} from '@aptura/db';
import { asc, eq, sql, type SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeContractTemplate,
  makeJob,
  makeJobStep,
  makeProject,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { MSA_TEMPLATE_KEY } from '../../core/pipeline/proof.js';
import { buildJobHandlers } from '../../job-handlers.js';
import { createTestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { advanceApplication, changeStatus, lockApplications } from './advance.js';

const database = useTestDatabase();
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const soon = () => new Date(Date.now() + 7 * DAY);

function only<T>([row]: T[]): T {
  if (row === undefined) throw new Error('Expected a row');
  return row;
}

let template: ReturnType<typeof makeMsa> | undefined;
async function makeMsa() {
  const { db } = database;
  const ops = await makeUser(db, 'ops');
  const made = await makeContractTemplate(db, ops.id);
  await db.execute(
    sql`update contract_templates set key = ${MSA_TEMPLATE_KEY} where id = ${made.template.id}`,
  );
  return made;
}

type Made = Awaited<ReturnType<typeof makeAssessment>>;

/** An application and its steps, in order, all locked. */
async function makeWorld(
  kinds: readonly StepKind[],
  status: ApplicationStatus,
  options: { evergreen?: boolean } = {},
) {
  const { db } = database;
  const ops = await makeUser(db, 'ops');
  const expert = await makeUser(db, 'expert');
  const project = await makeProject(db, ops.id);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  const job = await makeJob(db, ops.id, options.evergreen === true ? null : project.id);
  const jobStepRows: { row: JobStep; made: Made | null }[] = [];
  for (const [index, kind] of kinds.entries()) {
    const test = kind === 'assessment' || kind === 'project_test';
    const made = test ? await makeAssessment(db, ops.id, { maxAttempts: null }) : null;
    if (made !== null) {
      await db.execute(
        sql`update assessments set status = 'active' where id = ${made.assessment.id}`,
      );
    }
    jobStepRows.push({
      row: await makeJobStep(db, job.id, index + 1, kind, made?.assessment.id ?? null),
      made,
    });
  }
  const application = await makeApplication(db, expert.id, job.id);
  const steps: { id: string; made: Made | null }[] = [];
  for (const { row, made } of jobStepRows) {
    steps.push({ id: (await makeApplicationStep(db, application, row.id)).id, made });
  }
  if (status !== 'draft') {
    await db
      .update(applications)
      .set({ status, submittedAt: new Date() })
      .where(eq(applications.id, application.id));
  }

  const input = { expertId: expert.id, applicationId: application.id };
  const advance = (creating = false) =>
    db.transaction(
      async (tx) => {
        await lockUserRows(tx, [expert.id], []);
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, project.id))
          .for('share');
        await lockApplications(tx, expert.id, [application.id]);
        return advanceApplication(tx, { ...input, creating });
      },
      { isolationLevel: 'read committed' },
    );
  const stepStates = async () =>
    (
      await db
        .select({ id: applicationSteps.id, status: applicationSteps.status })
        .from(applicationSteps)
        .where(eq(applicationSteps.applicationId, application.id))
    ).sort(
      (a, b) => steps.findIndex(({ id }) => id === a.id) - steps.findIndex(({ id }) => id === b.id),
    );
  const states = async () => (await stepStates()).map(({ status: state }) => state);
  /** Everything the engine can write, in full. */
  const snapshot = async () => ({
    application: await db.select().from(applications).where(eq(applications.id, application.id)),
    steps: await db
      .select()
      .from(applicationSteps)
      .where(eq(applicationSteps.applicationId, application.id))
      .orderBy(asc(applicationSteps.id)),
    results: await db
      .select()
      .from(expertStepResults)
      .where(eq(expertStepResults.expertId, expert.id)),
    events: await db
      .select()
      .from(events)
      .where(eq(events.expertId, expert.id))
      .orderBy(asc(events.id)),
    jobs: await db.select().from(outboxMessages).orderBy(asc(outboxMessages.id)),
  });
  /** A repeat must leave every row as it was, including its timestamps. */
  const expectSettled = async () => {
    const before = await snapshot();
    expect(await advance()).toBe(only(before.application).status);
    expect(await snapshot()).toEqual(before);
  };
  const eventTypes = async () =>
    (
      await db
        .select({ type: events.type })
        .from(events)
        .where(eq(events.expertId, expert.id))
        .orderBy(asc(events.occurredAt), asc(events.id))
    ).map(({ type }) => type);

  const setCv = async () => {
    const id = newId();
    await db.insert(files).values({
      id,
      ownerUserId: expert.id,
      kind: 'cv',
      storageKey: `test/${id}`,
      contentType: 'text/plain',
      sizeBytes: 8,
      uploadedAt: new Date(),
      checkedAt: new Date(),
    });
    await db
      .update(expertProfiles)
      .set({ cvFileId: id })
      .where(eq(expertProfiles.userId, expert.id));
    return id;
  };
  const setDetails = () =>
    db
      .update(expertProfiles)
      .set({
        legalName: 'Ada Lovelace',
        phone: '+44 20 7946 0958',
        countryCode: 'GB',
        timezone: 'Europe/London',
        weeklyHoursAvailable: 10,
        detailsCompletedAt: new Date(),
      })
      .where(eq(expertProfiles.userId, expert.id));
  const verify = (
    values: {
      status?: 'approved' | 'rejected' | 'pending';
      completedAt?: Date;
      expiresAt?: Date;
    } = {},
  ) =>
    db
      .insert(identityVerifications)
      .values({
        expertId: expert.id,
        provider: 'fake',
        providerReference: newId(),
        status: 'approved',
        completedAt: values.status === 'pending' ? null : new Date(),
        ...values,
      })
      .returning();
  const sign = async () => {
    const msa = await (template ??= makeMsa());
    const fileId = newId();
    await db.insert(files).values({
      id: fileId,
      ownerUserId: expert.id,
      kind: 'contract',
      storageKey: `test/${fileId}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 1,
      uploadedAt: new Date(),
    });
    await db.insert(contracts).values({
      expertId: expert.id,
      templateId: msa.template.id,
      templateVersionId: msa.version.id,
      status: 'signed',
      signedAt: new Date(),
      signedFileId: fileId,
      signedSha256: 'a'.repeat(64),
      signerName: 'Ada Lovelace',
    });
  };
  const agree = async (values: Partial<typeof projectConsents.$inferInsert> = {}) => {
    const pay = { rateMinor: 4550, currency: 'GBP', rateUnit: 'task' as const };
    const offer = only(
      await db
        .insert(offers)
        .values({
          applicationId: application.id,
          projectId: project.id,
          status: 'accepted',
          ...pay,
          // Consent must match the offer it came from.
          startsOn: values.startsOn,
          sentAt: new Date(),
          respondedAt: new Date(),
          expiresAt: soon(),
          createdBy: ops.id,
        })
        .returning(),
    );
    await db.insert(projectConsents).values({
      expertId: expert.id,
      projectId: project.id,
      offerId: offer.id,
      ...pay,
      consentGeneration: 1,
      requirementsRevision: 1,
      acceptedAt: new Date(),
      expiresAt: soon(),
      ...values,
    });
  };
  const step = (index: number) => {
    const found = steps[index];
    if (found === undefined) throw new Error('No such step');
    return found;
  };
  const decide = async (index: number, passed: boolean, attemptNumber = 1) => {
    const { id: stepId, made } = step(index);
    if (made === null) throw new Error('Not a test');
    const id = newId();
    // The database's clock can be a little behind this one.
    const at = ago(1000);
    await db.insert(assessmentAttempts).values({
      id,
      expertId: expert.id,
      assessmentId: made.assessment.id,
      assessmentVersionId: made.version.id,
      applicationStepId: stepId,
      applicationId: application.id,
      attemptNumber,
      status: 'graded',
      startedAt: at,
      submittedAt: at,
      gradedAt: at,
      finalScore: passed ? 90 : 10,
      passed,
    });
    return id;
  };
  const operate = (values: Partial<typeof providerOperations.$inferInsert>) =>
    db
      .insert(providerOperations)
      .values({ expertId: expert.id, kind: 'identity', provider: 'fake', ...values })
      .returning();

  return {
    ...{ db, ops, expert, project, job, application, steps, step, input },
    ...{ advance, states, snapshot, expectSettled, eventTypes },
    ...{ setCv, setDetails, verify, sign, agree, decide, operate },
  };
}

async function deliver(attemptId: string) {
  const handle = buildJobHandlers(createTestApp(database.db).deps)['pipeline.reconcile_attempt'];
  if (handle === undefined) throw new Error('Missing reconcile job');
  await handle({ attemptId }, { jobId: newId(), messageId: newId(), attempt: 1 });
}

describe('the apply phase', () => {
  it('opens the CV, then details, and nothing later', async () => {
    const world = await makeWorld(['cv', 'details', 'assessment', 'identity'], 'draft');
    expect(await world.advance(true)).toBe('draft');
    expect(await world.states()).toEqual(['available', 'locked', 'locked', 'locked']);
    await world.expectSettled();

    await world.setCv();
    await world.advance();
    expect(await world.states()).toEqual(['passed', 'available', 'locked', 'locked']);
    await world.setDetails();
    // Identity is already approved, but its phase has not opened.
    await world.verify();
    expect(await world.advance()).toBe('draft');
    expect(await world.states()).toEqual(['passed', 'passed', 'locked', 'locked']);
    expect(await world.eventTypes()).toEqual(['step.completed', 'step.completed']);
    await world.expectSettled();
  });

  it('marks what was there at the start as carried over, without step events', async () => {
    const world = await makeWorld(['cv', 'details'], 'draft');
    await world.setCv();
    await world.setDetails();
    await world.advance(true);
    expect((await world.snapshot()).steps).toMatchObject([
      { status: 'passed', carriedOver: true },
      { status: 'passed', carriedOver: true },
    ]);
    expect(await world.eventTypes()).toEqual([]);
    await world.expectSettled();
  });
});

describe('the assess phase', () => {
  it('opens quizzes in order, never passes the expert, and keeps the apply steps', async () => {
    const world = await makeWorld(
      ['cv', 'details', 'assessment', 'assessment', 'identity'],
      'draft',
    );
    await world.setCv();
    await world.setDetails();
    await world.advance(true);
    await world.db
      .update(applications)
      .set({ status: 'submitted', submittedAt: new Date() })
      .where(eq(applications.id, world.application.id));
    expect(await world.advance()).toBe('in_assessment');
    expect(await world.states()).toEqual(['passed', 'passed', 'available', 'locked', 'locked']);
    expect(await world.eventTypes()).toEqual(['application.advanced']);
    await world.expectSettled();

    // The profile's CV can go away. The saved step stays as it was.
    await world.db
      .update(expertProfiles)
      .set({ cvFileId: null })
      .where(eq(expertProfiles.userId, world.expert.id));
    await world.decide(2, false);
    await world.advance();
    expect(await world.states()).toEqual(['passed', 'passed', 'failed', 'locked', 'locked']);
    await world.decide(2, true, 2);
    await world.advance();
    expect(await world.states()).toEqual(['passed', 'passed', 'passed', 'available', 'locked']);
    await world.decide(3, true);
    expect(await world.advance()).toBe('in_assessment');
    expect(await world.states()).toEqual(['passed', 'passed', 'passed', 'passed', 'locked']);
    await world.expectSettled();
  });

  it('stays submitted for ops when there is nothing to assess', async () => {
    const world = await makeWorld(['cv', 'identity'], 'submitted');
    expect(await world.advance()).toBe('submitted');
    expect(await world.eventTypes()).toEqual([]);
    await world.expectSettled();
  });

  it('uses a decided attempt before its delayed job, which then only saves the shared result', async () => {
    const world = await makeWorld(['assessment', 'assessment'], 'submitted');
    await world.advance();
    const attemptId = await world.decide(0, true);
    await world.advance();
    expect(await world.states()).toEqual(['passed', 'available']);
    const before = await world.snapshot();
    expect(before.results).toEqual([]);
    await deliver(attemptId);
    const after = await world.snapshot();
    expect(after).toEqual({ ...before, results: after.results });
    expect(after.results).toHaveLength(1);
    expect(after.results).toMatchObject([
      {
        assessmentId: world.step(0).made?.assessment.id,
        kind: 'assessment',
        status: 'passed',
        score: 90,
        sourceAttemptId: attemptId,
      },
    ]);
    await deliver(attemptId);
    expect(await world.snapshot()).toEqual(after);
    await world.expectSettled();
  });
});

describe('the onboard phase', () => {
  it('opens a contract after a project test that is already passed, in one run', async () => {
    const world = await makeWorld(['identity', 'project_test', 'contract'], 'onboarding');
    await world.advance();
    expect(await world.states()).toEqual(['available', 'locked', 'locked']);
    await world.decide(1, true);
    await world.advance();
    expect(await world.states()).toEqual(['available', 'locked', 'locked']);

    await world.verify();
    await world.advance();
    expect(await world.states()).toEqual(['passed', 'passed', 'available']);
    await world.expectSettled();
  });

  it('follows live work, and does nothing when it is cancelled', async () => {
    const world = await makeWorld(['identity', 'contract'], 'onboarding');
    const operation = only(await world.operate({}));
    await world.advance();
    expect(await world.states()).toEqual(['in_progress', 'locked']);
    await world.expectSettled();
    await world.db
      .update(providerOperations)
      .set({ state: 'cancelled', endedAt: new Date() })
      .where(eq(providerOperations.id, operation.id));
    await world.advance();
    expect(await world.states()).toEqual(['available', 'locked']);
    await world.expectSettled();
  });

  it('fails a rejected check until ops reopens it', async () => {
    const world = await makeWorld(['identity', 'contract'], 'onboarding');
    const identity = only(await world.verify({ status: 'rejected' }));
    const operation = only(
      await world.operate({
        state: 'rejected',
        identityVerificationId: identity.id,
        endedAt: new Date(),
      }),
    );
    await world.advance();
    expect(await world.states()).toEqual(['failed', 'locked']);
    expect(await world.eventTypes()).toEqual(['step.completed']);
    await world.expectSettled();
    await world.db
      .update(providerOperations)
      .set({ reopenedAt: new Date(), reopenedBy: world.ops.id })
      .where(eq(providerOperations.id, operation.id));
    await world.advance();
    expect(await world.states()).toEqual(['available', 'locked']);
    await world.expectSettled();
  });

  it('settles a longer chain of proof and passed tests in one run', async () => {
    const world = await makeWorld(
      ['identity', 'project_test', 'contract', 'project_test'],
      'onboarding',
    );
    await world.decide(1, true);
    await world.decide(3, true);
    await world.verify();
    await world.sign();
    await world.advance();
    expect(await world.states()).toEqual(['passed', 'passed', 'passed', 'passed']);
    await world.expectSettled();
  });

  async function makeRejectedContract() {
    const world = await makeWorld(['identity', 'contract'], 'onboarding');
    const identity = only(await world.verify({ completedAt: ago(DAY) }));
    const reject = async (endedAt: Date) => {
      const msa = await (template ??= makeMsa());
      const contractId = newId();
      await world.db.insert(contracts).values({
        id: contractId,
        expertId: world.expert.id,
        templateId: msa.template.id,
        templateVersionId: msa.version.id,
        status: 'voided',
        voidedAt: endedAt,
      });
      await world.operate({ kind: 'contract', contractId, state: 'rejected', endedAt });
    };
    const failures = async () =>
      (await world.snapshot()).events.filter(
        ({ type, subjectId }) => type === 'step.completed' && subjectId === world.step(1).id,
      );
    const expireIdentity = (id: string) =>
      world.db
        .update(identityVerifications)
        .set({ expiresAt: ago(1000) })
        .where(eq(identityVerifications.id, id));
    await reject(ago(5000));
    await world.advance();
    expect(await world.states()).toEqual(['passed', 'failed']);
    expect(await failures()).toMatchObject([{ payload: { passed: false } }]);
    return { world, identity, reject, failures, expireIdentity };
  }

  it('does not repeat a rejection when its step is locked, then opened again', async () => {
    const { world, identity, failures, expireIdentity } = await makeRejectedContract();
    let current = identity;
    for (let round = 0; round < 2; round += 1) {
      await expireIdentity(current.id);
      await world.advance();
      expect(await world.states()).toEqual(['available', 'locked']);
      await world.expectSettled();
      current = only(await world.verify());
      await world.advance();
      expect(await world.states()).toEqual(['passed', 'failed']);
      await world.expectSettled();
    }
    expect(await failures()).toHaveLength(1);
  });

  it.each(['locked', 'failed'] as const)(
    'records a later operation’s rejection when the step is %s',
    async (state) => {
      const { world, identity, reject, failures, expireIdentity } = await makeRejectedContract();
      if (state === 'locked') {
        await expireIdentity(identity.id);
        await world.advance();
      }
      expect((await world.states())[1]).toBe(state);
      await reject(ago(2000));
      if (state === 'locked') {
        await world.advance();
        await world.verify();
      }
      await world.advance();
      expect(await world.states()).toEqual(['passed', 'failed']);
      expect(await failures()).toHaveLength(2);
      await world.expectSettled();
    },
  );

  it('keeps an approval through a pending renewal, but not a newer rejection', async () => {
    const world = await makeWorld(['identity', 'contract'], 'onboarding');
    await world.verify({ completedAt: ago(2000) });
    await world.verify({ status: 'pending' });
    await world.advance();
    expect(await world.states()).toEqual(['passed', 'available']);
    await world.verify({ status: 'rejected' });
    await world.advance();
    expect(await world.states()).toEqual(['available', 'locked']);
    expect(await world.eventTypes()).toEqual(['step.completed', 'step.reopened']);
    await world.expectSettled();
  });

  it('marks proof from before the application as carried over', async () => {
    const world = await makeWorld(['identity', 'contract'], 'onboarding');
    await world.verify({ completedAt: ago(DAY) });
    await world.advance();
    expect((await world.snapshot()).steps.map(({ carriedOver }) => carriedOver)).toContain(true);
    await world.expectSettled();
  });

  it('reopens an expired identity step in onboarding', async () => {
    const world = await makeWorld(['identity', 'contract'], 'onboarding');
    const identity = only(
      await world.verify({ completedAt: ago(DAY), expiresAt: new Date(Date.now() + DAY) }),
    );
    await world.advance();
    expect(await world.states()).toEqual(['passed', 'available']);
    await world.db
      .update(identityVerifications)
      .set({ expiresAt: ago(1000) })
      .where(eq(identityVerifications.id, identity.id));
    expect(await world.advance()).toBe('onboarding');
    expect(await world.states()).toEqual(['available', 'locked']);
    expect(await world.eventTypes()).toEqual(['step.completed', 'step.reopened']);
    await world.expectSettled();
  });

  it('keeps the steps of a ready application when identity expires', async () => {
    const world = await makeWorld(['identity', 'contract'], 'onboarding');
    const identity = only(await world.verify());
    await world.sign();
    await world.agree();
    expect(await world.advance()).toBe('ready');
    await world.db
      .update(identityVerifications)
      .set({ expiresAt: ago(1000) })
      .where(eq(identityVerifications.id, identity.id));
    await world.expectSettled();
    expect(await world.states()).toEqual(['passed', 'passed']);
  });
});

describe('becoming ready', () => {
  async function makeReadyWorld(
    kinds: readonly StepKind[] = ['identity', 'contract'],
    options = {},
  ) {
    const world = await makeWorld(kinds, 'onboarding', options);
    await world.verify();
    await world.sign();
    return world;
  }
  const expectWaiting = async (world: Awaited<ReturnType<typeof makeWorld>>) => {
    expect(await world.advance()).toBe('onboarding');
    expect(await world.eventTypes()).not.toContain('application.onboarded');
    await world.expectSettled();
  };

  it('needs consent, and records it once', async () => {
    const world = await makeReadyWorld();
    await expectWaiting(world);
    await world.agree();
    expect(await world.advance()).toBe('ready');
    expect(
      (await world.eventTypes()).filter((type) => type === 'application.onboarded'),
    ).toHaveLength(1);
    await world.expectSettled();
  });

  it('needs identity and a signed agreement even when the job lists neither', async () => {
    const world = await makeWorld(['project_test'], 'onboarding');
    await world.agree();
    const attemptId = await world.decide(0, true);
    await expectWaiting(world);
    await world.verify();
    await expectWaiting(world);
    await world.sign();
    // The test's shared result is not saved until its job runs.
    await expectWaiting(world);
    await deliver(attemptId);
    expect(await world.advance()).toBe('ready');
  });

  it.each([
    ['expired consent', { acceptedAt: ago(2 * DAY), expiresAt: ago(DAY) }],
    ['a start date that has passed', { startsOn: '2020-01-01' }],
    ['an ended consent', { status: 'withdrawn' as const, endedAt: new Date() }],
  ])('refuses %s', async (_name, values) => {
    const world = await makeReadyWorld();
    await world.agree(values);
    await expectWaiting(world);
  });

  it('refuses a paused project, and old consent after it reopens', async () => {
    const world = await makeReadyWorld();
    await world.agree();
    const set = (status: 'paused' | 'active') =>
      world.db.update(projects).set({ status }).where(eq(projects.id, world.project.id));
    await set('paused');
    await expectWaiting(world);
    await world.db
      .insert(projectStaffingState)
      .values({ projectId: world.project.id, consentGeneration: 2 });
    await set('active');
    await expectWaiting(world);
  });

  it('refuses consent given before the required tests changed', async () => {
    const world = await makeReadyWorld();
    await world.agree();
    await world.db
      .insert(projectStaffingState)
      .values({ projectId: world.project.id, requirementsRevision: 2 });
    await expectWaiting(world);
  });

  it('refuses a missing project test, even with consent', async () => {
    const world = await makeReadyWorld();
    const { assessment } = await makeAssessment(world.db, world.ops.id);
    await world.db.insert(projectTestRequirements).values({
      projectId: world.project.id,
      assessmentId: assessment.id,
      createdBy: world.ops.id,
    });
    await world.agree();
    await expectWaiting(world);
  });

  it('refuses an expired project test result', async () => {
    const world = await makeReadyWorld(['project_test', 'identity', 'contract']);
    await world.agree();
    const { made } = world.step(0);
    if (made === null) throw new Error('Not a test');
    const versionId = newId();
    await world.db.insert(assessmentVersions).values({
      id: versionId,
      assessmentId: made.assessment.id,
      version: 2,
      content: { questions: [] },
      passScore: 70,
      resultValidDays: 1,
      publishedAt: new Date(),
      createdBy: world.ops.id,
    });
    const at = ago(3 * DAY);
    await world.db.insert(assessmentAttempts).values({
      expertId: world.expert.id,
      assessmentId: made.assessment.id,
      assessmentVersionId: versionId,
      applicationStepId: world.step(0).id,
      applicationId: world.application.id,
      attemptNumber: 1,
      status: 'graded',
      startedAt: at,
      submittedAt: at,
      gradedAt: at,
      finalScore: 90,
      passed: true,
    });
    await expectWaiting(world);
    expect((await world.states())[0]).toBe('available');
  });

  it('needs an accepted offer, but no project terms, for an evergreen job', async () => {
    const world = await makeReadyWorld(['identity', 'contract'], { evergreen: true });
    await expectWaiting(world);
    await world.db.insert(offers).values({
      applicationId: world.application.id,
      projectId: null,
      status: 'accepted',
      rateMinor: 4550,
      currency: 'GBP',
      rateUnit: 'task',
      sentAt: new Date(),
      respondedAt: new Date(),
      expiresAt: soon(),
      createdBy: world.ops.id,
    });
    expect(await world.advance()).toBe('ready');
    await world.expectSettled();
    const [job] = await world.db.select().from(jobs).where(eq(jobs.id, world.job.id));
    expect(job?.projectId).toBeNull();
  });
});

describe('changeStatus', () => {
  it('refuses a move that is not allowed, or that someone else made first', async () => {
    const world = await makeWorld(['cv'], 'submitted');
    const row = { id: world.application.id, expertId: world.expert.id };
    const change = (status: ApplicationStatus, to: ApplicationStatus) =>
      world.db.transaction((tx) => changeStatus(tx, { ...row, status }, to));
    const before = await world.snapshot();
    await expect(change('submitted', 'ready')).rejects.toMatchObject({ reason: 'stale_state' });
    await expect(change('passed', 'offered')).rejects.toMatchObject({ reason: 'stale_state' });
    expect(await world.snapshot()).toEqual(before);
  });

  it('keeps the microseconds of an exact SQL time, which a Date would lose', async () => {
    const exact = '2026-12-01T10:20:30.123457Z';
    const save = async (decidedAt: Date | SQL<Date>) => {
      const world = await makeWorld(['cv'], 'in_assessment');
      const { application, db, expert, ops } = world;
      await db.transaction(async (tx) => {
        await lockUserRows(tx, [expert.id], []);
        await lockApplications(tx, expert.id, [application.id]);
        await changeStatus(
          tx,
          { id: application.id, expertId: expert.id, status: 'in_assessment' },
          'passed',
          { decidedAt, decidedBy: ops.id },
        );
      });
      const [saved] = await db
        .select({
          status: applications.status,
          decidedAt: assessmentTimestampText<string | null>(applications.decidedAt),
        })
        .from(applications)
        .where(eq(applications.id, application.id));
      return saved;
    };
    expect(await save(sql<Date>`${exact}::timestamptz`)).toEqual({
      status: 'passed',
      decidedAt: exact,
    });
    expect(await save(new Date(exact))).toEqual({
      status: 'passed',
      decidedAt: '2026-12-01T10:20:30.123000Z',
    });
  });
});
