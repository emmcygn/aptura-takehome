import {
  agreementAddenda,
  applications,
  applicationSteps,
  assessmentAttempts,
  contracts,
  contractTemplates,
  eraseExpertPersonalData,
  events,
  expertProfiles,
  expertStepResults,
  files,
  identityVerifications,
  lockUserRows,
  newId,
  offers,
  outboxMessages,
  projectConsents,
  projects,
  projectStaffingState,
  projectTestRequirements,
  providerOperations,
  users,
  type Db,
  type StepKind,
  type Tx,
} from '@aptura/db';
import { POOL_STATUSES, USER_STATUSES, type PoolStatus, type UserStatus } from '@aptura/db/enums';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeContractTemplate,
  makeJob,
  makeJobStep,
  makeProject,
  makeUser,
} from '../../../../packages/db/src/testing/fixtures.js';
import { AppError } from '../core/errors/app-error.js';
import { MSA_TEMPLATE_KEY } from '../core/pipeline/proof.js';
import { buildJobHandlers } from '../job-handlers.js';
import { createTestApp } from './app.js';
import { lockRace, userForUpdate } from './lock-race.js';

/*
 * One expert on the way to `ready`, shared by the tests in each module that can
 * make an application ready: applications (the reconcile job and advance),
 * onboarding (identity) and staffing (agreeing to consent again). Each module
 * passes its own final step to `itFollowsTheAccountCheck`. Other modules are
 * reached only through the job handlers and `seams`.
 */

type TestDatabase = { readonly db: Db; readonly url: string };

export const ago = (ms: number) => new Date(Date.now() - ms);
export const soon = () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
export const pay = { rateMinor: 4550, currency: 'GBP', rateUnit: 'task' as const };

export function only<T>([row]: T[]): T {
  if (row === undefined) throw new Error('Expected a row');
  return row;
}

/** Runs the queued `pipeline.reconcile_attempt` job for one attempt. */
export async function deliver(db: Db, attemptId: string) {
  const handle = buildJobHandlers(createTestApp(db).deps)['pipeline.reconcile_attempt'];
  if (handle === undefined) throw new Error('Missing reconcile job');
  await handle({ attemptId }, { jobId: newId(), messageId: newId(), attempt: 1 });
}

const msaVersions = new Map<string, string>();

/**
 * One expert with an approved identity check and a signed agreement. The
 * project requires one test, which is not a step on any of their applications.
 */
export async function makeReadyWorld(database: TestDatabase) {
  const { db } = database;
  const { applicationLifecycle } = createTestApp(db).deps.seams;
  const ops = await makeUser(db, 'ops');
  const expert = await makeUser(db, 'expert');
  const project = await makeProject(db, ops.id);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  const required = await makeAssessment(db, ops.id, { maxAttempts: null });
  await db
    .insert(projectTestRequirements)
    .values({ projectId: project.id, assessmentId: required.assessment.id, createdBy: ops.id });
  await db.insert(identityVerifications).values({
    expertId: expert.id,
    provider: 'fake',
    providerReference: newId(),
    status: 'approved',
    completedAt: new Date(),
  });
  const [saved] = await db
    .select({ id: contractTemplates.id })
    .from(contractTemplates)
    .where(eq(contractTemplates.key, MSA_TEMPLATE_KEY));
  let template: { templateId: string; versionId: string };
  if (saved === undefined) {
    const made = await makeContractTemplate(db, ops.id);
    await db.execute(
      sql`update contract_templates set key = ${MSA_TEMPLATE_KEY} where id = ${made.template.id}`,
    );
    template = { templateId: made.template.id, versionId: made.version.id };
    msaVersions.set(made.template.id, made.version.id);
  } else {
    template = { templateId: saved.id, versionId: msaVersions.get(saved.id) ?? '' };
  }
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
    templateId: template.templateId,
    templateVersionId: template.versionId,
    status: 'signed',
    signedAt: new Date(),
    signedFileId: fileId,
    signedSha256: 'a'.repeat(64),
    signerName: 'Ada Lovelace',
  });

  /** An application in onboarding, with one finished step of each kind. */
  const onboard = async (
    options: { projectId?: string | null; kinds?: readonly StepKind[] } = {},
  ) => {
    const projectId = options.projectId === undefined ? project.id : options.projectId;
    const job = await makeJob(db, ops.id, projectId);
    const application = await makeApplication(db, expert.id, job.id);
    for (const [index, kind] of (options.kinds ?? (['identity', 'contract'] as const)).entries()) {
      const jobStep = await makeJobStep(db, job.id, index + 1, kind);
      await makeApplicationStep(db, application, jobStep.id);
    }
    await db
      .update(applications)
      .set({ status: 'onboarding', submittedAt: new Date() })
      .where(eq(applications.id, application.id));
    return { id: application.id, jobId: job.id, projectId };
  };
  const offer = async (
    application: { id: string; projectId: string | null },
    status: 'sent' | 'accepted' | 'withdrawn' = 'accepted',
  ) =>
    only(
      await db
        .insert(offers)
        .values({
          applicationId: application.id,
          projectId: application.projectId,
          status,
          ...pay,
          sentAt: new Date(),
          respondedAt: status === 'sent' ? null : new Date(),
          expiresAt: soon(),
          createdBy: ops.id,
        })
        .returning(),
    );
  const agree = async (offerId: string) =>
    db.insert(projectConsents).values({
      expertId: expert.id,
      projectId: project.id,
      offerId,
      ...pay,
      consentGeneration: 1,
      requirementsRevision: 1,
      acceptedAt: new Date(),
      expiresAt: soon(),
    });
  let attemptNumber = 0;
  /** A decided attempt at the required test. Its queued job has not run. */
  const decide = async (passed: boolean) => {
    const id = newId();
    attemptNumber += 1;
    const at = ago(10_000 - attemptNumber * 1000);
    await db.insert(assessmentAttempts).values({
      id,
      expertId: expert.id,
      assessmentId: required.assessment.id,
      assessmentVersionId: required.version.id,
      projectId: project.id,
      attemptNumber,
      status: 'graded',
      startedAt: at,
      submittedAt: at,
      gradedAt: at,
      passed,
      finalScore: passed ? 90 : 40,
    });
    return id;
  };
  const advance = (applicationId: string, on: Db = db) =>
    on.transaction(
      async (tx) => {
        await lockUserRows(tx, [expert.id], []);
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, project.id))
          .for('share');
        await applicationLifecycle.lock(tx, expert.id, [applicationId]);
        return applicationLifecycle.advance(tx, { expertId: expert.id, applicationId });
      },
      { isolationLevel: 'read committed' },
    );
  const status = async (applicationId: string) =>
    only(
      await db
        .select({ status: applications.status })
        .from(applications)
        .where(eq(applications.id, applicationId)),
    ).status;
  const countEvents = (type: string, subjectId?: string) =>
    db.$count(
      events,
      and(
        eq(events.expertId, expert.id),
        eq(events.type, type),
        subjectId === undefined ? undefined : eq(events.subjectId, subjectId),
      ),
    );
  return {
    ...{ db, ops, expert, project, required },
    ...{ onboard, offer, agree, decide, advance, status, countEvents },
  };
}

export type ReadyWorld = Awaited<ReturnType<typeof makeReadyWorld>>;

/**
 * An onboarding application with a passed test whose job has run, and an
 * accepted offer with consent. It needs only the step the caller adds.
 */
export async function onboardWithEverything(world: ReadyWorld) {
  const application = await world.onboard();
  await deliver(world.db, await world.decide(true));
  await world.agree((await world.offer(application)).id);
  return application;
}

export interface Account {
  status: UserStatus;
  pool: PoolStatus;
}

export const ACCOUNTS: Account[] = USER_STATUSES.flatMap((status) =>
  POOL_STATUSES.map((pool) => ({ status, pool })),
);
// Listed one by one, so any new status is refused until someone adds it here.
const ALLOWED = ['active/active', 'active/paused'];
export const isAllowed = ({ status, pool }: Account) => ALLOWED.includes(`${status}/${pool}`);

/**
 * Test only: this is not a real way to suspend, block or reactivate someone.
 * Like erasure, it locks the user before it changes either row.
 */
export const saveAccount = (db: Db, expertId: string, { status, pool }: Account) =>
  db.transaction(
    async (tx) => {
      await lockUserRows(tx, [expertId], []);
      await tx.update(users).set({ status }).where(eq(users.id, expertId));
      await tx
        .update(expertProfiles)
        .set({ poolStatus: pool })
        .where(eq(expertProfiles.userId, expertId));
    },
    { isolationLevel: 'read committed' },
  );

/** The real internal function. The public route is not used. */
export const erase = (db: Db, expertId: string) =>
  db.transaction((tx) => eraseExpertPersonalData(tx, expertId, { actorUserId: null }), {
    isolationLevel: 'read committed',
  });

export const readAccount = async ({ db, expert }: ReadyWorld) =>
  only(
    await db
      .select({
        status: users.status,
        pool: expertProfiles.poolStatus,
        erased: sql<boolean>`${users.anonymizedAt} IS NOT NULL`,
      })
      .from(users)
      .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
      .where(eq(users.id, expert.id)),
  );

/** Every row a ready decision reads or writes, in full. `readAccount` covers the account. */
export async function readAll({ db, expert, project }: ReadyWorld) {
  const own = db
    .select({ id: applications.id })
    .from(applications)
    .where(eq(applications.expertId, expert.id));
  return {
    applications: await db
      .select()
      .from(applications)
      .where(eq(applications.expertId, expert.id))
      .orderBy(asc(applications.id)),
    steps: await db
      .select()
      .from(applicationSteps)
      .where(inArray(applicationSteps.applicationId, own))
      .orderBy(asc(applicationSteps.id)),
    offers: await db
      .select()
      .from(offers)
      .where(inArray(offers.applicationId, own))
      .orderBy(asc(offers.id)),
    consents: await db
      .select()
      .from(projectConsents)
      .where(eq(projectConsents.expertId, expert.id))
      .orderBy(asc(projectConsents.id)),
    addenda: await db
      .select()
      .from(agreementAddenda)
      .where(eq(agreementAddenda.expertId, expert.id))
      .orderBy(asc(agreementAddenda.id)),
    identity: await db
      .select()
      .from(identityVerifications)
      .where(eq(identityVerifications.expertId, expert.id))
      .orderBy(asc(identityVerifications.id)),
    contracts: await db
      .select()
      .from(contracts)
      .where(eq(contracts.expertId, expert.id))
      .orderBy(asc(contracts.id)),
    operations: await db
      .select()
      .from(providerOperations)
      .where(eq(providerOperations.expertId, expert.id))
      .orderBy(asc(providerOperations.id)),
    attempts: await db
      .select()
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.expertId, expert.id))
      .orderBy(asc(assessmentAttempts.id)),
    results: await db
      .select()
      .from(expertStepResults)
      .where(eq(expertStepResults.expertId, expert.id))
      .orderBy(asc(expertStepResults.id)),
    project: await db.select().from(projects).where(eq(projects.id, project.id)),
    staffing: await db
      .select()
      .from(projectStaffingState)
      .where(eq(projectStaffingState.projectId, project.id)),
    requirements: await db
      .select()
      .from(projectTestRequirements)
      .where(eq(projectTestRequirements.projectId, project.id)),
    events: await db
      .select()
      .from(events)
      .where(eq(events.expertId, expert.id))
      .orderBy(asc(events.id)),
    jobs: await db.select().from(outboxMessages).orderBy(asc(outboxMessages.id)),
  };
}

export type Rows = Awaited<ReturnType<typeof readAll>>;

export const outcomeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'finished',
    (error: unknown) => {
      if (error instanceof AppError) return error.reason;
      return error instanceof Error ? error.name : 'unknown';
    },
  );

export const onboarded = (world: ReadyWorld, applicationId: string) =>
  world.countEvents('application.onboarded', applicationId);

/** Each new event adds its own notification job, and there are no other new jobs. */
export function expectOneJobPerEvent(before: Rows, after: Rows) {
  const oldEvents = new Set(before.events.map(({ id }) => id));
  const oldJobs = new Set(before.jobs.map(({ id }) => id));
  const added = after.jobs.filter(({ id }) => !oldJobs.has(id));
  expect(added.every(({ jobName }) => jobName === 'notification.dispatch')).toBe(true);
  expect(added.map(({ payload }) => (payload as { eventId: string }).eventId).sort()).toEqual(
    after.events
      .map(({ id }) => id)
      .filter((id) => !oldEvents.has(id))
      .sort(),
  );
}

/** Only reconcile saves something when refused: its result, steps, events and their jobs. */
export function expectOnlyRealProgress(savesProgress: boolean, before: Rows, after: Rows) {
  if (!savesProgress) {
    expect(after).toEqual(before);
    return;
  }
  const { steps, results, events: saved, jobs: queued } = after;
  expect(after).toEqual({ ...before, steps, results, events: saved, jobs: queued });
  expect(steps.map(({ status }) => status)).toEqual(['passed', 'passed']);
  expect(results).toMatchObject([
    { status: 'passed', score: 90, sourceAttemptId: only(before.attempts).id },
  ]);
  expect(before.events).toEqual([]);
  expect(saved.map(({ type }) => type)).toEqual([
    'step.completed',
    'step.completed',
    'step.completed',
  ]);
  expect(new Set(saved.map(({ subjectId }) => subjectId))).toEqual(
    new Set([only(before.project).id, ...steps.map(({ id }) => id)]),
  );
}

/** The last write before an application can become ready. */
export interface FinalStep {
  /** An application that only needs `finish`. Everything else is in place. */
  prepare(world: ReadyWorld): Promise<{
    application: { id: string };
    finish: (on: Db) => Promise<unknown>;
  }>;
  /** Writers that check the account themselves, before they save anything. */
  checksFirst: boolean;
  /** Only reconcile saves its own progress when the account is refused. */
  savesProgress: boolean;
  /** The statement that takes the expert's user lock. */
  userLock: RegExp;
  /**
   * User locks taken and committed before the one that saves. Identity's refresh
   * checks the account under the lock and commits before it asks the provider, so
   * to be ready first the race must pause inside the save instead.
   */
  earlierUserLocks?: number;
}

/** `userForUpdate`, or the weaker lock the reconcile job takes. */
export const reconcileUserLock = /select .* from "users" .* for no key update$/i;
export { userForUpdate };

const CHANGES = {
  // The real internal erasure function.
  erase: { run: erase, saved: { status: 'deactivated', pool: 'blocked', erased: true } },
  // Test writers that lock the user. They prove nothing about a real one.
  suspend: {
    run: (db: Db, id: string) => saveAccount(db, id, { status: 'suspended', pool: 'active' }),
    saved: { status: 'suspended', pool: 'active', erased: false },
  },
  block: {
    run: (db: Db, id: string) => saveAccount(db, id, { status: 'active', pool: 'blocked' }),
    saved: { status: 'active', pool: 'blocked', erased: false },
  },
};
type Change = keyof typeof CHANGES;

/**
 * Registers the account-check tests for each final step: every account state,
 * and a race with each change in both orders. `checkAccount` is the onboarding
 * module's own rule. Only that module passes it, and its cases cover every
 * account state, so the rule is pinned to `ALLOWED` once.
 */
export function itFollowsTheAccountCheck(
  database: TestDatabase,
  finals: Record<string, FinalStep>,
  checkAccount?: (tx: Tx, expertId: string) => Promise<void>,
) {
  const names = Object.keys(finals);
  const finalOf = (name: string) => {
    const final = finals[name];
    if (final === undefined) throw new Error(`Unknown final step ${name}`);
    return final;
  };

  it.each(names.flatMap((final) => ACCOUNTS.map((account) => ({ final, ...account }))))(
    '$final follows the same rule as checkAccount for $status/$pool',
    async ({ final: name, ...account }) => {
      const final = finalOf(name);
      const world = await makeReadyWorld(database);
      const { application, finish } = await final.prepare(world);
      await saveAccount(world.db, world.expert.id, account);
      const before = await readAll(world);
      const allowed = isAllowed(account);

      const outcome = await outcomeOf(finish(world.db));
      const after = await readAll(world);
      expect({
        outcome,
        status: await world.status(application.id),
        onboarded: await onboarded(world, application.id),
        ...(checkAccount === undefined
          ? {}
          : {
              checkAccount: await outcomeOf(
                world.db.transaction((tx) => checkAccount(tx, world.expert.id)),
              ),
            }),
        account: await readAccount(world),
      }).toEqual({
        outcome: allowed || !final.checksFirst ? 'finished' : 'account_blocked',
        status: allowed ? 'ready' : 'onboarding',
        onboarded: allowed ? 1 : 0,
        ...(checkAccount === undefined
          ? {}
          : { checkAccount: allowed ? 'finished' : 'account_blocked' }),
        account: { ...account, erased: false },
      });
      expectOneJobPerEvent(before, after);
      if (!allowed) expectOnlyRealProgress(final.savesProgress, before, after);

      // Repeating it changes nothing.
      expect(await outcomeOf(finish(world.db))).toBe(outcome);
      expect(await readAll(world)).toEqual(after);
    },
  );

  const races = names.flatMap((final) =>
    (Object.keys(CHANGES) as Change[]).map((change) => ({ final, change })),
  );

  it.each(races)('$final waits for $change, then refuses', async ({ final: name, change }) => {
    const final = finalOf(name);
    const world = await makeReadyWorld(database);
    const { application, finish } = await final.prepare(world);
    const before = await readAll(world);
    const { run, saved } = CHANGES[change];
    const [, outcome] = await lockRace<unknown, string>(database, {
      first: (db) => run(db, world.expert.id),
      second: (db) => outcomeOf(finish(db)),
      waitsOn: final.userLock,
    });
    const refusal = change === 'erase' ? 'ExpertErasedError' : 'account_blocked';
    expect({
      outcome,
      status: await world.status(application.id),
      onboarded: await onboarded(world, application.id),
      account: await readAccount(world),
    }).toEqual({
      outcome: final.checksFirst ? refusal : 'finished',
      status: 'onboarding',
      onboarded: 0,
      account: saved,
    });
    const after = await readAll(world);
    if (change === 'erase') {
      // Erasure also cleans up other rows. It must not add any progress.
      const { steps, results, consents } = before;
      expect(after).toMatchObject({ steps, results, consents });
    } else {
      expectOnlyRealProgress(final.savesProgress, before, after);
    }
  });

  it.each(races)(
    '$change waits for $final, which is ready first',
    async ({ final: name, change }) => {
      const final = finalOf(name);
      const world = await makeReadyWorld(database);
      const { application, finish } = await final.prepare(world);
      const before = await readAll(world);
      const { run, saved } = CHANGES[change];
      await lockRace<unknown, unknown>(database, {
        first: finish,
        pauseAfter: final.userLock,
        userId: world.expert.id,
        skipMatches: final.earlierUserLocks ?? 0,
        second: (db) => run(db, world.expert.id),
        waitsOn: userForUpdate,
      });
      const after = await readAll(world);
      expect({
        status: await world.status(application.id),
        onboarded: await onboarded(world, application.id),
        steps: after.steps.map(({ status }) => status),
        results: after.results.map(({ status }) => status),
        activeConsents: after.consents.filter(({ status }) => status === 'active').length,
        account: await readAccount(world),
      }).toEqual({
        status: 'ready',
        onboarded: 1,
        steps: ['passed', 'passed'],
        results: ['passed'],
        activeConsents: 1,
        account: saved,
      });
      const { attempts, requirements, staffing, project } = before;
      expect(after).toMatchObject({ requirements, staffing, project });
      if (change !== 'erase') {
        expect(after.attempts).toEqual(attempts);
        expectOneJobPerEvent(before, after);
      }
    },
  );
}
