import {
  applications,
  applicationSteps,
  assessmentAttempts,
  createDb,
  events,
  expertProfiles,
  expertStepResults,
  identityVerifications,
  jobs,
  lockUserRows,
  newId,
  offers,
  projectConsents,
  projects,
  providerOperations,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import { and, eq, sql, TransactionRollbackError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  openTransaction,
  untilBlocked,
} from '../../../../../packages/db/src/testing/concurrency.js';
import {
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeJob,
  makeJobStep,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { MSA_TEMPLATE_KEY } from '../../core/pipeline/proof.js';
import { useTestDatabase } from '../../testing/database.js';
import { lockRace } from '../../testing/lock-race.js';
import {
  ago,
  deliver,
  erase,
  expectOneJobPerEvent,
  itFollowsTheAccountCheck,
  makeReadyWorld,
  onboarded,
  onboardWithEverything,
  only,
  pay,
  readAccount,
  readAll,
  reconcileUserLock,
  saveAccount,
  soon,
  userForUpdate,
  type FinalStep,
  type ReadyWorld,
} from '../../testing/ready-world.js';
import { advanceApplication, lockApplications } from './advance.js';
import { refreshApplicationTests } from './reconcile.js';

const database = useTestDatabase();
const makeWorld = () => makeReadyWorld(database);

describe('becoming ready', () => {
  it('needs this application’s own accepted offer, even with no project', async () => {
    const world = await makeWorld();
    const evergreen = await world.onboard({ projectId: null });
    expect(await world.advance(evergreen.id)).toBe('onboarding');
    await world.offer(evergreen, 'withdrawn');
    await world.offer(evergreen, 'sent');
    // The old offer was replaced, and the new one has no answer yet.
    expect(await world.advance(evergreen.id)).toBe('onboarding');
    await world.db
      .update(offers)
      .set({ status: 'accepted', respondedAt: new Date() })
      .where(and(eq(offers.applicationId, evergreen.id), eq(offers.status, 'sent')));
    expect(await world.advance(evergreen.id)).toBe('ready');
    expect(await world.countEvents('application.onboarded')).toBe(1);
  });

  it('does not use consent from another application for the same project', async () => {
    const world = await makeWorld();
    const first = await world.onboard();
    const second = await world.onboard();
    await deliver(world.db, await world.decide(true));
    await world.offer(first);
    await world.agree((await world.offer(second)).id);
    expect(await world.advance(first.id)).toBe('onboarding');
    expect(await world.advance(second.id)).toBe('ready');
  });

  it('does not use an old saved pass after a newer fail whose job has not run', async () => {
    const world = await makeWorld();
    const application = await world.onboard();
    await deliver(world.db, await world.decide(true));
    await world.decide(false);
    await world.agree((await world.offer(application)).id);
    expect(await world.advance(application.id)).toBe('onboarding');
  });
});

describe('the reconcile job', () => {
  it('makes every ready application move, and records each change once', async () => {
    const world = await makeWorld();
    const waiting = await world.onboard();
    const evergreen = await world.onboard({ projectId: null });
    await world.agree((await world.offer(waiting)).id);
    await world.offer(evergreen);
    const fail = await world.decide(false);
    await deliver(world.db, fail);
    expect(await world.status(waiting.id)).toBe('onboarding');
    // The evergreen job has no project, so the required test does not apply.
    expect(await world.status(evergreen.id)).toBe('ready');

    const pass = await world.decide(true);
    expect(await world.advance(waiting.id)).toBe('onboarding');
    await deliver(world.db, pass);
    expect(await world.status(waiting.id)).toBe('ready');
    await deliver(world.db, pass);
    await deliver(world.db, fail);
    expect(await world.countEvents('application.onboarded')).toBe(2);
    expect(await world.countEvents('step.completed', world.project.id)).toBe(2);
  });

  // The test saves the account states directly. Only the job is real. Of the
  // code checked, only erasure changes them, and it also sets `anonymizedAt`.
  it.each([
    { account: 'active', pool: 'active', becomes: 'ready' },
    { account: 'suspended', pool: 'active', becomes: 'onboarding' },
    { account: 'deactivated', pool: 'active', becomes: 'onboarding' },
    { account: 'active', pool: 'blocked', becomes: 'onboarding' },
  ] as const)(
    'leaves a finished application $becomes when the account is $account and the pool is $pool',
    async ({ account, pool, becomes }) => {
      const world = await makeWorld();
      const application = await world.onboard();
      await world.agree((await world.offer(application)).id);
      const pass = await world.decide(true);
      await world.db.update(users).set({ status: account }).where(eq(users.id, world.expert.id));
      await world.db
        .update(expertProfiles)
        .set({ poolStatus: pool })
        .where(eq(expertProfiles.userId, world.expert.id));
      await deliver(world.db, pass);
      expect({
        status: await world.status(application.id),
        onboarded: await world.countEvents('application.onboarded', application.id),
      }).toEqual({ status: becomes, onboarded: becomes === 'ready' ? 1 : 0 });
    },
  );

  it('moves an application whose first test was passed', async () => {
    const { db, ops, expert } = await makeWorld();
    const { assessment, version } = await makeAssessment(db, ops.id, { maxAttempts: null });
    const next = await makeAssessment(db, ops.id, { maxAttempts: null });
    const job = await makeJob(db, ops.id);
    const application = await makeApplication(db, expert.id, job.id);
    const steps: string[] = [];
    for (const [index, made] of [assessment, next.assessment].entries()) {
      const jobStep = await makeJobStep(db, job.id, index + 1, 'assessment', made.id);
      steps.push((await makeApplicationStep(db, application, jobStep.id)).id);
    }
    await db
      .update(applications)
      .set({ status: 'submitted', submittedAt: new Date() })
      .where(eq(applications.id, application.id));
    const id = newId();
    const at = ago(5_000);
    await db.insert(assessmentAttempts).values({
      id,
      expertId: expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
      applicationId: application.id,
      applicationStepId: only(steps),
      attemptNumber: 1,
      status: 'graded',
      startedAt: at,
      submittedAt: at,
      gradedAt: at,
      finalScore: 90,
      passed: true,
    });
    await deliver(db, id);
    await deliver(db, id);
    expect(
      only(await db.select().from(applications).where(eq(applications.id, application.id))).status,
    ).toBe('in_assessment');
    expect(
      await db.$count(
        events,
        and(eq(events.subjectId, application.id), eq(events.type, 'application.advanced')),
      ),
    ).toBe(1);
  });

  it('waits for a project pause, then does not make the application ready', async () => {
    const world = await makeWorld();
    const application = await world.onboard();
    await world.agree((await world.offer(application)).id);
    const pass = await world.decide(true);
    await lockRace(database, {
      first: (db) =>
        db.transaction((tx) =>
          tx
            .update(projects)
            .set({ status: 'paused' })
            .where(eq(projects.id, world.project.id))
            .execute(),
        ),
      second: (db) => deliver(db, pass),
      waitsOn: /select .* from "projects" .* for share$/i,
    });
    expect(await world.status(application.id)).toBe('onboarding');
  });

  it('holds the project, so a pause waits until the application is ready', async () => {
    const world = await makeWorld();
    const application = await world.onboard();
    await world.agree((await world.offer(application)).id);
    const pass = await world.decide(true);
    await lockRace(database, {
      first: (db) => deliver(db, pass),
      pauseAfter: /select .* from "projects" .* for share$/i,
      second: (db) =>
        db.transaction((tx) =>
          tx
            .update(projects)
            .set({ status: 'paused' })
            .where(eq(projects.id, world.project.id))
            .execute(),
        ),
      waitsOn: /update "projects"/i,
    });
    expect(await world.status(application.id)).toBe('ready');
  });
});

describe('a job that moves to another project', () => {
  it('starts again and waits for the new project before deciding', async () => {
    const world = await makeWorld();
    const { db, ops, expert } = world;
    const moved = await makeProject(db, ops.id);
    await db.update(projects).set({ status: 'active' }).where(eq(projects.id, moved.id));
    const application = await world.onboard();
    // Everything needed for the new project is in place, so only its status matters.
    const accepted = await world.offer({ id: application.id, projectId: moved.id });
    await db.insert(projectConsents).values({
      expertId: expert.id,
      projectId: moved.id,
      offerId: accepted.id,
      ...pay,
      consentGeneration: 1,
      requirementsRevision: 1,
      acceptedAt: new Date(),
      expiresAt: soon(),
    });
    const pass = await world.decide(true);

    const worker = createDb(database.url, { max: 1 });
    const moving = await openTransaction(db);
    const pausing = await openTransaction(db);
    try {
      const pid = only(await worker.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`));
      await moving.tx
        .update(jobs)
        .set({ projectId: moved.id })
        .where(eq(jobs.id, application.jobId));
      await pausing.tx.update(projects).set({ status: 'paused' }).where(eq(projects.id, moved.id));
      const done = deliver(worker, pass);
      done.catch(() => {});
      await untilBlocked(db, pid.pid, moving.pid);
      await moving.commit();
      // Its first try locked only the old project. It must not go on without the new one.
      await untilBlocked(db, pid.pid, pausing.pid);
      await pausing.commit();
      await done;
    } finally {
      await moving.rollback();
      await pausing.rollback();
      await worker.$client.end({ timeout: 1 });
    }
    expect(await world.status(application.id)).toBe('onboarding');
  });

  it('cannot move while the reconcile job is deciding', async () => {
    const world = await makeWorld();
    const moved = await makeProject(world.db, world.ops.id);
    const application = await world.onboard();
    await world.agree((await world.offer(application)).id);
    const pass = await world.decide(true);
    await lockRace(database, {
      first: (db) => deliver(db, pass),
      pauseAfter: /select .* from "jobs" .* for share$/i,
      second: (db) =>
        db.transaction((tx) =>
          tx
            .update(jobs)
            .set({ projectId: moved.id })
            .where(eq(jobs.id, application.jobId))
            .execute(),
        ),
      waitsOn: /update "jobs"/i,
    });
    expect(await world.status(application.id)).toBe('ready');
  });
});

describe('refreshApplicationTests', () => {
  it('updates this application’s steps but never the shared result, in either order', async () => {
    for (const refreshFirst of [true, false]) {
      const { db, ops, expert, project } = await makeWorld();
      const { assessment, version } = await makeAssessment(db, ops.id, { maxAttempts: null });
      const make = async () => {
        const job = await makeJob(db, ops.id, project.id);
        const application = await makeApplication(db, expert.id, job.id);
        const jobStep = await makeJobStep(db, job.id, 1, 'project_test', assessment.id);
        const step = await makeApplicationStep(db, application, jobStep.id);
        await db
          .update(applications)
          .set({ status: 'onboarding', submittedAt: new Date() })
          .where(eq(applications.id, application.id));
        return { id: application.id, stepId: step.id };
      };
      const first = await make();
      const second = await make();
      const attemptId = newId();
      const at = ago(5_000);
      // A standalone attempt, so its event belongs to the project.
      await db.insert(assessmentAttempts).values({
        id: attemptId,
        expertId: expert.id,
        assessmentId: assessment.id,
        assessmentVersionId: version.id,
        projectId: project.id,
        attemptNumber: 1,
        status: 'graded',
        startedAt: at,
        submittedAt: at,
        gradedAt: at,
        finalScore: 90,
        passed: true,
      });
      const refresh = () =>
        db.transaction(async (tx) => {
          await lockUserRows(tx, [expert.id], []);
          await lockApplications(tx, expert.id, [first.id]);
          await refreshApplicationTests(tx, expert.id, first.id);
        });
      const stepStatus = async (id: string) =>
        only(await db.select().from(applicationSteps).where(eq(applicationSteps.id, id))).status;
      const results = () =>
        db.$count(
          expertStepResults,
          and(
            eq(expertStepResults.expertId, expert.id),
            eq(expertStepResults.assessmentId, assessment.id),
          ),
        );
      if (refreshFirst) {
        await refresh();
        expect(await stepStatus(first.stepId)).toBe('passed');
        expect(await stepStatus(second.stepId)).toBe('locked');
        expect(await results()).toBe(0);
      }
      await deliver(db, attemptId);
      await refresh();
      await deliver(db, attemptId);
      expect(await stepStatus(first.stepId)).toBe('passed');
      expect(await stepStatus(second.stepId)).toBe('passed');
      expect(await results()).toBe(1);
      const completed = (subjectId: string) =>
        db.$count(events, and(eq(events.subjectId, subjectId), eq(events.type, 'step.completed')));
      expect(await completed(first.stepId)).toBe(1);
      expect(await completed(second.stepId)).toBe(1);
      expect(await completed(project.id)).toBe(1);
    }
  });
});

describe('a reopened check', () => {
  it.each([false, true])(
    'records one reopening, with the step locked in between: %s',
    async (lockedBetween) => {
      const { db, expert, ops, countEvents, advance } = await makeWorld();
      const job = await makeJob(db, ops.id);
      const application = await makeApplication(db, expert.id, job.id);
      const first = await makeJobStep(db, job.id, 1, 'contract');
      const second = await makeJobStep(db, job.id, 2, 'identity');
      await makeApplicationStep(db, application, first.id);
      const step = await makeApplicationStep(db, application, second.id);
      await db
        .update(applications)
        .set({ status: 'onboarding', submittedAt: new Date() })
        .where(eq(applications.id, application.id));
      await db
        .update(identityVerifications)
        .set({ status: 'rejected' })
        .where(eq(identityVerifications.expertId, expert.id));
      const check = only(
        await db
          .select({ id: identityVerifications.id })
          .from(identityVerifications)
          .where(eq(identityVerifications.expertId, expert.id)),
      );
      const operation = only(
        await db
          .insert(providerOperations)
          .values({
            expertId: expert.id,
            kind: 'identity',
            provider: 'fake',
            identityVerificationId: check.id,
            state: 'rejected',
            endedAt: ago(1_000),
          })
          .returning(),
      );
      const state = async () =>
        only(await db.select().from(applicationSteps).where(eq(applicationSteps.id, step.id)))
          .status;
      await advance(application.id);
      expect(await state()).toBe('failed');
      const setContract = (status: 'voided' | 'signed') =>
        db.execute(
          sql`update contract_templates set key = ${status === 'voided' ? 'msa_old' : MSA_TEMPLATE_KEY}
              where key in ('msa_old', ${MSA_TEMPLATE_KEY})`,
        );
      if (lockedBetween) {
        await setContract('voided');
        await advance(application.id);
        expect(await state()).toBe('locked');
        await setContract('signed');
      }
      await db
        .update(providerOperations)
        .set({ reopenedAt: new Date(), reopenedBy: ops.id })
        .where(eq(providerOperations.id, operation.id));
      await advance(application.id);
      await advance(application.id);
      expect(await state()).toBe('available');
      expect(await countEvents('step.reopened', step.id)).toBe(1);
      const [event] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.subjectId, step.id), eq(events.type, 'step.reopened')));
      expect(event?.payload).toEqual({
        stepKind: 'identity',
        attemptId: null,
        cause: 'identity_retry',
      });
    },
  );
});

describe('the account check before ready', () => {
  type World = ReadyWorld;

  // The identity and consent finals are in onboarding/ready-identity.test.ts
  // and staffing/ready-consent.test.ts. The identity cases also pin
  // onboarding's checkAccount to the same rule for every account state.
  const FINALS = {
    reconcile: {
      prepare: async (world) => {
        const application = await world.onboard();
        await world.agree((await world.offer(application)).id);
        const pass = await world.decide(true);
        return { application, finish: (on: Db): Promise<unknown> => deliver(on, pass) };
      },
      checksFirst: false,
      savesProgress: true,
      userLock: reconcileUserLock,
    },
    advance: {
      prepare: async (world) => {
        const application = await onboardWithEverything(world);
        return {
          application,
          finish: (on: Db): Promise<unknown> => world.advance(application.id, on),
        };
      },
      checksFirst: false,
      savesProgress: false,
      userLock: userForUpdate,
    },
  } satisfies Record<string, FinalStep>;
  const beforeFinal = (world: World, final: keyof typeof FINALS) => FINALS[final].prepare(world);

  itFollowsTheAccountCheck(database, FINALS);

  const advanceIn = async (tx: Tx, { expert, project }: World, applicationId: string) => {
    await lockUserRows(tx, [expert.id], []);
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, project.id))
      .for('share');
    await lockApplications(tx, expert.id, [applicationId]);
    return advanceApplication(tx, { expertId: expert.id, applicationId });
  };

  it.each(['reconcile', 'advance'] as const)(
    '%s does not make an erased expert ready',
    async (final) => {
      const world = await makeWorld();
      const { application, finish } = await beforeFinal(world, final);
      await erase(world.db, world.expert.id);
      expect(await readAccount(world)).toEqual({
        status: 'deactivated',
        pool: 'blocked',
        erased: true,
      });
      const before = await readAll(world);
      await finish(world.db);
      expect(await readAll(world)).toEqual(before);

      // Not a supported state. It shows that `anonymizedAt` is enough on its own.
      await saveAccount(world.db, world.expert.id, { status: 'active', pool: 'active' });
      await finish(world.db);
      expect(await world.status(application.id)).toBe('onboarding');
      expect(await readAll(world)).toEqual(before);
    },
  );

  // The database normally refuses all of these. Each is rolled back.
  it.each(['unknown status', 'unknown pool', 'missing profile'] as const)(
    'refuses a user with an %s',
    async (problem) => {
      const world = await makeWorld();
      const { application } = await beforeFinal(world, 'advance');
      const before = await readAll(world);
      let status: string | undefined;
      await expect(
        world.db.transaction(async (tx) => {
          const { id } = world.expert;
          if (problem === 'unknown status') {
            await tx.execute(sql`ALTER TABLE users DROP CONSTRAINT users_status_check`);
            await tx.execute(sql`UPDATE users SET status = 'unknown' WHERE id = ${id}`);
          } else if (problem === 'unknown pool') {
            await tx.execute(
              sql`ALTER TABLE expert_profiles DROP CONSTRAINT expert_profiles_pool_status_check`,
            );
            await tx.execute(
              sql`UPDATE expert_profiles SET pool_status = 'unknown' WHERE user_id = ${id}`,
            );
          } else {
            await tx.execute(sql`SET LOCAL session_replication_role = replica`);
            await tx.delete(expertProfiles).where(eq(expertProfiles.userId, id));
            await tx.execute(sql`SET LOCAL session_replication_role = origin`);
          }
          status = await advanceIn(tx, world, application.id);
          tx.rollback();
        }),
      ).rejects.toThrow(TransactionRollbackError);
      expect(status).toBe('onboarding');
      expect(await readAll(world)).toEqual(before);
      expect(await world.advance(application.id)).toBe('ready');
    },
  );

  // Restoring access is a test fixture, not a real reactivation journey.
  it.each(['reconcile', 'advance'] as const)(
    'becomes ready on the next ordinary %s after access is restored',
    async (next) => {
      const world = await makeWorld();
      const { application, finish } = await beforeFinal(world, 'reconcile');
      const again = () => (next === 'reconcile' ? finish(world.db) : world.advance(application.id));
      await saveAccount(world.db, world.expert.id, { status: 'suspended', pool: 'blocked' });
      await finish(world.db);
      await saveAccount(world.db, world.expert.id, { status: 'active', pool: 'active' });
      const before = await readAll(world);
      // Restoring access alone changes nothing.
      expect(await world.status(application.id)).toBe('onboarding');
      await again();
      const after = await readAll(world);
      expect(await world.status(application.id)).toBe('ready');
      expect(await onboarded(world, application.id)).toBe(1);
      expect(after).toEqual({
        ...before,
        applications: after.applications,
        events: after.events,
        jobs: after.jobs,
      });
      expect(after.events).toHaveLength(before.events.length + 1);
      expectOneJobPerEvent(before, after);
      await again();
      expect(await readAll(world)).toEqual(after);
    },
  );

  it('rolls back the status and its event together', async () => {
    const world = await makeWorld();
    const { application } = await beforeFinal(world, 'advance');
    const before = await readAll(world);
    let status: string | undefined;
    await expect(
      world.db.transaction(async (tx) => {
        status = await advanceIn(tx, world, application.id);
        tx.rollback();
      }),
    ).rejects.toThrow(TransactionRollbackError);
    expect(status).toBe('ready');
    expect(await readAll(world)).toEqual(before);
  });

  it.each(['ready', 'staffed'] as const)('leaves an earlier %s application alone', async (was) => {
    const world = await makeWorld();
    const { application, finish } = await beforeFinal(world, 'reconcile');
    await finish(world.db);
    expect(await world.status(application.id)).toBe('ready');
    if (was === 'staffed') {
      await world.db
        .update(applications)
        .set({ status: 'staffed' })
        .where(eq(applications.id, application.id));
    }
    await saveAccount(world.db, world.expert.id, { status: 'suspended', pool: 'blocked' });
    const before = await readAll(world);
    await finish(world.db);
    expect(await world.advance(application.id)).toBe(was);
    expect(await readAll(world)).toEqual(before);
  });
});
