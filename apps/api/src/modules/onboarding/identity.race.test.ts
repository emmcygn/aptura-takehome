import {
  applications,
  applicationSteps,
  assessmentAttempts,
  events,
  ExpertErasedError,
  expertProfiles,
  identityVerifications,
  lockExpertsForPersonalData,
  newId,
  outboxMessages,
  providerOperations,
  users,
  type Db,
} from '@aptura/db';
import type { IdentityPort } from '@aptura/ports';
import { and, eq, inArray } from 'drizzle-orm';
import { beforeEach, expect, it } from 'vitest';
import {
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeJob,
  makeJobStep,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { readProof } from '../../core/pipeline/proof.js';
import { buildJobHandlers } from '../../job-handlers.js';
import { createTestApp, type TestApp } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { latch, lockRace, raceErasure, userForUpdate } from '../../testing/lock-race.js';
import { checkIdentity, openIdentity, refreshIdentity, startIdentity } from './identity.js';
import {
  readMyProofView,
  readOperation,
  reopenOperation,
  retryingWrite,
  type ProviderDeps,
} from './operations.js';

const database = useTestDatabase();
let target: TestApp;

beforeEach(() => {
  target = createTestApp(database.db);
});

function providerDeps(
  db: Db,
  answer?: Awaited<ReturnType<IdentityPort['getResult']>>,
): ProviderDeps {
  const { env, ports, seams } = target.deps;
  const identity: IdentityPort =
    answer === undefined
      ? ports.identity
      : {
          createSession: (input) => ports.identity.createSession(input),
          cleanup: (operationId) => ports.identity.cleanup(operationId),
          getResult: () => Promise.resolve(answer),
        };
  return {
    db,
    env,
    ports: { ...ports, identity },
    lifecycle: seams.applicationLifecycle,
    readOfferTerms: null,
    signal: new AbortController().signal,
    write: retryingWrite(db),
  };
}

async function makeOnboarding() {
  const { db } = database;
  const [expert, ops] = [await insertUser(db, 'expert'), await insertUser(db, 'ops')];
  const job = await makeJob(db, ops.id);
  const application = await makeApplication(db, expert.id, job.id);
  await db
    .update(applications)
    .set({ status: 'onboarding', submittedAt: new Date() })
    .where(eq(applications.id, application.id));
  const jobStep = await makeJobStep(db, job.id, 1, 'identity');
  const step = await makeApplicationStep(db, application, jobStep.id);
  return { expert, ops, job, application, step };
}

const operations = (expertId: string) =>
  database.db.select().from(providerOperations).where(eq(providerOperations.expertId, expertId));

const checks = (expertId: string) =>
  database.db
    .select()
    .from(identityVerifications)
    .where(eq(identityVerifications.expertId, expertId));

const countEvents = async (expertId: string, types: string[]) =>
  (
    await database.db
      .select({ type: events.type })
      .from(events)
      .where(and(eq(events.expertId, expertId), inArray(events.type, types)))
  ).map(({ type }) => type);

it('two starts save one operation, and the second waits for the first one’s user lock', async () => {
  const { expert } = await makeOnboarding();
  const [first, second] = await lockRace(database, {
    first: (db) => startIdentity(providerDeps(db), expert.id),
    pauseAfter: userForUpdate,
    userId: expert.id,
    second: (db) => startIdentity(providerDeps(db), expert.id),
    waitsOn: userForUpdate,
  });
  expect(first).toEqual(second);
  expect(await operations(expert.id)).toMatchObject([{ state: 'open', url: first.url }]);
  expect(await checks(expert.id)).toHaveLength(1);
  expect(await countEvents(expert.id, ['identity.started'])).toHaveLength(1);
});

it('two replies to the same create save one link and one check', async () => {
  const { expert } = await makeOnboarding();
  const operationId = newId();
  await database.db
    .insert(providerOperations)
    .values({ id: operationId, expertId: expert.id, kind: 'identity', provider: 'fake' });
  const operation = await readOperation(database.db, operationId);
  if (operation === null) throw new Error('Missing operation');
  // Both replies have arrived. The fake would need the same user lock to make them.
  const created = await target.deps.ports.identity.createSession({
    operationId,
    expertId: expert.id,
    returnUrl: new URL('/onboarding', target.deps.env.EXPERT_APP_URL).href,
  });
  const open = (db: Db) => {
    const deps = providerDeps(db, { status: 'pending' });
    deps.ports.identity.createSession = () => Promise.resolve(created);
    return openIdentity(deps, operation, { id: expert.id, role: 'expert' });
  };
  const [first, second] = await lockRace(database, {
    first: open,
    pauseAfter: userForUpdate,
    userId: expert.id,
    second: open,
    waitsOn: userForUpdate,
  });
  expect(first).toBe(second);
  expect(await checks(expert.id)).toHaveLength(1);
  expect(await countEvents(expert.id, ['identity.started'])).toHaveLength(1);
});

type Answer = Awaited<ReturnType<IdentityPort['getResult']>>;

/**
 * A refresh that has passed its first account check. The next user lock it
 * takes is the one for saving, so races on that lock are about the save.
 */
async function saveAnswer(expertId: string, answer: Answer) {
  const [operation] = await operations(expertId);
  if (operation === undefined) throw new Error('Missing operation');
  return (db: Db) =>
    checkIdentity(providerDeps(db, answer), operation, { id: expertId, role: 'expert' });
}

it.each([
  { winner: 'approved', loser: 'rejected', final: 'approved' },
  { winner: 'rejected', loser: 'approved', final: 'rejected' },
  // A pending answer is never final, whichever order they're saved in.
  { winner: 'pending', loser: 'approved', final: 'approved' },
  { winner: 'approved', loser: 'pending', final: 'approved' },
  { winner: 'pending', loser: 'rejected', final: 'rejected' },
  { winner: 'rejected', loser: 'pending', final: 'rejected' },
] as const)('ends as $final when $winner is saved before $loser', async (race) => {
  const { winner, loser, final } = race;
  const { expert, step } = await makeOnboarding();
  await startIdentity(providerDeps(database.db), expert.id);
  await lockRace(database, {
    first: await saveAnswer(expert.id, { status: winner }),
    pauseAfter: userForUpdate,
    userId: expert.id,
    second: await saveAnswer(expert.id, { status: loser }),
    waitsOn: userForUpdate,
  });
  expect(await checks(expert.id)).toMatchObject([{ status: final }]);
  expect(await operations(expert.id)).toMatchObject([{ state: final, url: null }]);
  expect(await countEvents(expert.id, ['identity.approved', 'identity.rejected'])).toEqual([
    `identity.${final}`,
  ]);
  expect(await countEvents(expert.id, ['identity.submitted'])).toHaveLength(
    winner === 'pending' ? 1 : 0,
  );
  const [saved] = await database.db
    .select({ status: applicationSteps.status })
    .from(applicationSteps)
    .where(eq(applicationSteps.id, step.id));
  expect(saved?.status).toBe(final === 'approved' ? 'passed' : 'failed');
});

async function makeTestAfterIdentity() {
  const { db } = database;
  const { expert, ops, job, application } = await makeOnboarding();
  const { assessment, version } = await makeAssessment(db, ops.id);
  const jobStep = await makeJobStep(db, job.id, 2, 'project_test', assessment.id);
  const step = await makeApplicationStep(db, application, jobStep.id);
  await startIdentity(providerDeps(db), expert.id);
  const attemptId = newId();
  const gradedAt = new Date();
  await db.insert(assessmentAttempts).values({
    id: attemptId,
    expertId: expert.id,
    assessmentId: assessment.id,
    assessmentVersionId: version.id,
    applicationId: application.id,
    applicationStepId: step.id,
    attemptNumber: 1,
    status: 'graded',
    startedAt: gradedAt,
    submittedAt: gradedAt,
    gradedAt,
    finalScore: 90,
    passed: true,
  });
  return { expert, step, attemptId };
}

it('uses a result corrected while the proof waits for the user lock', async () => {
  const { expert, step, attemptId } = await makeTestAfterIdentity();
  let corrected: unknown;
  await lockRace<unknown, unknown>(database, {
    first: (db) => db.transaction((tx) => lockExpertsForPersonalData(tx, [expert.id])),
    pauseAfter: userForUpdate,
    userId: expert.id,
    second: await saveAnswer(expert.id, { status: 'approved' }),
    waitsOn: userForUpdate,
    // Runs once the second is waiting, on another connection.
    inspectWhileBlocked: async () => {
      corrected = await database.db
        .update(assessmentAttempts)
        .set({ passed: false, finalScore: 10 })
        .where(eq(assessmentAttempts.id, attemptId))
        .returning({ passed: assessmentAttempts.passed });
    },
  });
  expect(corrected).toEqual([{ passed: false }]);
  const [saved] = await database.db
    .select()
    .from(applicationSteps)
    .where(eq(applicationSteps.id, step.id));
  expect(saved).toMatchObject({ status: 'failed', resultAttemptId: attemptId, score: 10 });
});

const firstCheckRaces = (['creating', 'open', 'waiting'] as const).flatMap((state) =>
  (['blocked', 'suspended'] as const).flatMap((to) =>
    (['change', 'check'] as const).map((winner) => ({ state, to, winner })),
  ),
);

it.each(firstCheckRaces)(
  'refresh of $state work saves nothing when the account is $to and the $winner locks first',
  async ({ state, to, winner }) => {
    const { db } = database;
    const { expert } = await makeOnboarding();
    if (state === 'creating') {
      await db
        .insert(providerOperations)
        .values({ id: newId(), expertId: expert.id, kind: 'identity', provider: 'fake' });
    } else {
      await startIdentity(providerDeps(db), expert.id);
      if (state === 'waiting') await refreshIdentity(providerDeps(db), expert.id);
    }
    const savedWork = async () => ({
      operations: await operations(expert.id),
      checks: await checks(expert.id),
      applications: await db
        .select()
        .from(applications)
        .where(eq(applications.expertId, expert.id)),
      steps: await db
        .select({ step: applicationSteps })
        .from(applicationSteps)
        .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
        .where(eq(applications.expertId, expert.id)),
      events: await db.select().from(events).where(eq(events.expertId, expert.id)),
      jobs: await db.select().from(outboxMessages).orderBy(outboxMessages.id),
    });
    const before = await savedWork();

    const changed = latch();
    const changeAccount = async (on: Db) => {
      await on.transaction(async (tx) => {
        await lockExpertsForPersonalData(tx, [expert.id]);
        if (to === 'suspended') {
          await tx.update(users).set({ status: to }).where(eq(users.id, expert.id));
        } else {
          await tx
            .update(expertProfiles)
            .set({ poolStatus: to })
            .where(eq(expertProfiles.userId, expert.id));
        }
      });
      changed.resolve();
    };
    let calls = 0;
    const refresh = (on: Db) => {
      const deps = providerDeps(on, { status: 'approved' });
      // Any call replies after the change, so the last check has to refuse it.
      const call = async <T>(reply: T) => {
        calls += 1;
        await changed.promise;
        return reply;
      };
      deps.ports.identity = {
        createSession: ({ operationId }) =>
          call({
            providerRef: `fake-idv-${operationId}`,
            url: 'http://localhost:5173/fake/identity/x',
          }),
        getResult: () => call({ status: 'approved' }),
        cleanup: () => Promise.reject(new Error('Unexpected cleanup')),
      };
      return refreshIdentity(deps, expert.id).catch((error: unknown) => error);
    };
    const results = await lockRace<unknown, unknown>(database, {
      first: winner === 'change' ? changeAccount : refresh,
      pauseAfter: userForUpdate,
      userId: expert.id,
      second: winner === 'change' ? refresh : changeAccount,
      waitsOn: userForUpdate,
    });
    expect(results[winner === 'change' ? 1 : 0]).toMatchObject({ reason: 'account_blocked' });
    // If the first check won, one call was allowed. Its reply still can't be saved.
    expect(calls).toBe(winner === 'change' ? 0 : 1);
    expect(await savedWork()).toEqual(before);
  },
);

const PRIVATE_REASON = 'Document number 12345 did not match';

/** Each kind of write, from its own starting point. */
const writers = {
  start: async (expertId: string) => (db: Db) =>
    startIdentity(providerDeps(db), expertId).then(() => undefined),
  save: async (expertId: string) => {
    const operationId = newId();
    await database.db
      .insert(providerOperations)
      .values({ id: operationId, expertId, kind: 'identity', provider: 'fake' });
    const operation = await readOperation(database.db, operationId);
    if (operation === null) throw new Error('Missing operation');
    return (db: Db) => {
      const deps = providerDeps(db, { status: 'pending' });
      deps.ports.identity.createSession = () =>
        Promise.resolve({
          providerRef: `fake-idv-${operationId}`,
          url: 'http://localhost:5173/fake/identity/x',
        });
      return openIdentity(deps, operation, { id: expertId, role: 'expert' }).then(() => undefined);
    };
  },
  settle: async (expertId: string) => {
    await startIdentity(providerDeps(database.db), expertId);
    return saveAnswer(expertId, { status: 'rejected', reason: PRIVATE_REASON });
  },
} satisfies Record<string, (expertId: string) => Promise<(db: Db) => Promise<void>>>;

// Cancelling what is already saved belongs to the erasure hook. These check the
// writes themselves.
it.each(['start', 'save', 'settle'] as const)(
  'saves nothing when erasure gets the user lock before the %s',
  async (kind) => {
    const { expert } = await makeOnboarding();
    const write = await writers[kind](expert.id);
    const before = { operations: await operations(expert.id), checks: await checks(expert.id) };
    const { result } = await raceErasure(database, 'before', expert.id, (db) =>
      write(db).catch((error: unknown) => error),
    );
    expect(result).toBeInstanceOf(ExpertErasedError);
    expect({
      operations: await operations(expert.id),
      checks: (await checks(expert.id)).map(({ status }) => status),
    }).toEqual({
      operations: before.operations,
      checks: before.checks.map(({ status }) => status),
    });
  },
);

it('erasure waits for a rejection to be saved, then clears its private reason', async () => {
  const { expert } = await makeOnboarding();
  const write = await writers.settle(expert.id);
  let saved: unknown;
  await raceErasure(database, 'after', expert.id, write, {
    // After the save, but before erasure can continue.
    inspectWriter: async (tx) => {
      [saved] = await tx
        .select({ reason: identityVerifications.failureReason })
        .from(identityVerifications)
        .where(eq(identityVerifications.expertId, expert.id));
    },
  });
  expect(saved).toEqual({ reason: PRIVATE_REASON });
  expect(await operations(expert.id)).toMatchObject([{ state: 'rejected', url: null }]);
  expect(await checks(expert.id)).toMatchObject([{ status: 'rejected', failureReason: null }]);
});

// Core erasure doesn't clear this link. Its hook isn't built, and public
// `eraseExpert` refuses. See issue 5 in `docs/known-issues-onboarding.md`.
it('erasure waits for a link to be saved, but does not clear it yet', async () => {
  const { expert } = await makeOnboarding();
  const write = await writers.save(expert.id);
  await raceErasure(database, 'after', expert.id, write);
  expect(await operations(expert.id)).toMatchObject([
    { state: 'open', url: 'http://localhost:5173/fake/identity/x' },
  ]);
  expect(await checks(expert.id)).toMatchObject([{ status: 'pending' }]);
});

it('erasure waits for the start to reserve its operation, then refuses its link', async () => {
  const { expert } = await makeOnboarding();
  const write = await writers.start(expert.id);
  // Erasure is already waiting, so it gets the lock before the provider's create.
  const { result } = await raceErasure<unknown>(database, 'after', expert.id, (db) =>
    write(db).catch((error: unknown) => error),
  );
  expect(result).toMatchObject({ reason: 'provider_unavailable' });
  expect((result as Error).cause).toBeInstanceOf(ExpertErasedError);
  expect(await operations(expert.id)).toMatchObject([{ state: 'creating', url: null }]);
  expect(await checks(expert.id)).toEqual([]);
});

it('a newer rejection replaces an older approval that has not expired', async () => {
  const { expert } = await makeOnboarding();
  await startIdentity(providerDeps(database.db), expert.id);
  await database.db.insert(identityVerifications).values({
    expertId: expert.id,
    status: 'approved',
    provider: 'fake',
    providerReference: `earlier-${expert.id}`,
    completedAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  expect(await readProof(database.db, expert.id, 'identity')).not.toBeNull();
  await refreshIdentity(providerDeps(database.db, { status: 'rejected' }), expert.id);
  expect(await readProof(database.db, expert.id, 'identity')).toBeNull();
  expect(await readMyProofView(database.db, expert.id, 'identity')).toMatchObject({
    state: 'rejected',
    nextAction: 'wait_for_team',
  });
});

it('a late approval of a reopened check does not change the new one', async () => {
  const { expert, ops } = await makeOnboarding();
  await startIdentity(providerDeps(database.db), expert.id);
  const [old] = await operations(expert.id);
  if (old === undefined) throw new Error('Missing operation');
  const asked = latch();
  const reply = latch();
  const slow = providerDeps(database.db, { status: 'approved' });
  slow.ports.identity.getResult = async () => {
    asked.resolve();
    await reply.promise;
    return { status: 'approved' };
  };
  const late = refreshIdentity(slow, expert.id);
  await asked.promise;
  await refreshIdentity(providerDeps(database.db, { status: 'rejected' }), expert.id);
  await reopenOperation(providerDeps(database.db), ops.id, {
    operationId: old.id,
    reason: 'A clearer photo is on its way',
  });
  await startIdentity(providerDeps(database.db), expert.id);
  const saved = { operations: await operations(expert.id), checks: await checks(expert.id) };
  reply.resolve();
  await late;
  expect({
    operations: await operations(expert.id),
    checks: await checks(expert.id),
  }).toEqual(saved);
  expect(saved.operations.map(({ state }) => state).sort()).toEqual(['open', 'rejected']);
  expect(await readProof(database.db, expert.id, 'identity')).toBeNull();
});

it.each(['proof', 'reconcile'] as const)(
  'matches the project test to its saved attempt when %s gets the user lock first',
  async (winner) => {
    const { db } = database;
    const { expert, step, attemptId } = await makeTestAfterIdentity();

    const saveProof = await saveAnswer(expert.id, { status: 'approved' });
    const reconcile = async (db: Db) => {
      const handle = buildJobHandlers(createTestApp(db).deps)['pipeline.reconcile_attempt'];
      if (handle === undefined) throw new Error('Missing reconcile job');
      await handle({ attemptId }, { jobId: newId(), messageId: newId(), attempt: 1 });
    };
    const userForNoKeyUpdate = /select .* from "users" .* for no key update$/i;
    const [first, second, pauseAfter, waitsOn] =
      winner === 'proof'
        ? [saveProof, reconcile, userForUpdate, userForNoKeyUpdate]
        : [reconcile, saveProof, userForNoKeyUpdate, userForUpdate];
    await lockRace<void, void>(database, {
      first,
      pauseAfter,
      userId: expert.id,
      second,
      waitsOn,
    });

    const [saved] = await db
      .select()
      .from(applicationSteps)
      .where(eq(applicationSteps.id, step.id));
    expect(saved).toMatchObject({ status: 'passed', resultAttemptId: attemptId, score: 90 });
    const completed = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.subjectId, step.id), eq(events.type, 'step.completed')));
    expect(completed).toHaveLength(1);
  },
);
