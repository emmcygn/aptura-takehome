import {
  acquireRecoveryLease,
  createDb,
  events,
  ExpertErasedError,
  expertProfiles,
  files,
  integritySignals,
  newId,
  outboxMessages,
  projectAssignments,
  projects,
  releaseRecoveryLease,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import { createTestDatabase, loadTestEnv } from '@aptura/db/testing';
import { MemoryQueue } from '@aptura/ports';
import { eq, sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { buildJobHandlers } from '../job-handlers.js';
import { createTestApp } from '../testing/app.js';
import { lockRace, userForUpdate } from '../testing/lock-race.js';
import { silentLogger } from '../testing/logger.js';
import { createErasure } from './erasure-hooks.js';
import { findDatabaseError } from './errors/describe-error.js';
import { recordEvent } from './events/record-event.js';
import type { NamedErasureHook } from './hooks.js';
import { relayOnce } from './jobs/relay.js';
import { recoveryFence } from './recovery/fence.js';

async function deliverCleanup(db: Db, id: string) {
  const queue = new MemoryQueue();
  const app = createTestApp(db);
  const send = vi.spyOn(queue, 'sendEnvelope');
  const stop = new AbortController();
  try {
    expect((await relayOnce({ db, queue, log: silentLogger })).sent).toBe(1);
    expect(send.mock.calls.map(([job]) => job.jobId)).toEqual([id]);
    const consuming = queue.consume(buildJobHandlers(app.deps), stop.signal);
    try {
      await vi.waitFor(async () => {
        const [job] = await db.select().from(outboxMessages).where(eq(outboxMessages.id, id));
        expect(job?.completedAt).toBeInstanceOf(Date);
      });
    } finally {
      stop.abort();
      await consuming;
    }
  } finally {
    await app.app.close();
  }
}

it('keeps a failed module hook, its queued work and core erasure in one transaction', async () => {
  const { createDb, events, newId, users } = await import('@aptura/db');
  const { createTestDatabase, loadTestEnv } = await import('@aptura/db/testing');
  const { createErasure } = await import('./erasure-hooks.js');
  const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  const db = createDb(database.url);
  const [id, relatedId, eventId] = [newId(), newId(), newId()];
  let abort = true;
  const erase = createErasure([
    {
      name: 'test.erase',
      discoverUsers: async () => ({ update: [relatedId] }),
      async run(tx, { enqueueCleanup }) {
        await tx
          .update(users)
          .set({ fullName: 'Cleared by module' })
          .where(eq(users.id, relatedId));
        enqueueCleanup('notification.dispatch', { eventId });
        enqueueCleanup('notification.dispatch', { eventId });
        if (abort) throw new Error('private hook failure');
      },
    },
  ]);
  const readUser = async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0];
  try {
    await db.insert(users).values(
      [id, relatedId].map((id) => ({
        id,
        email: `${id}@example.test`,
        role: 'expert' as const,
        fullName: 'Demo Expert',
        passwordHash: 'test',
      })),
    );
    await expect(erase(db, id, { actorUserId: null })).rejects.toThrow(
      'Erasure could not be completed',
    );
    expect(await readUser(id)).toMatchObject({ anonymizedAt: null, fullName: 'Demo Expert' });
    expect(await readUser(relatedId)).toMatchObject({ fullName: 'Demo Expert' });
    expect(await db.select().from(events).where(eq(events.expertId, id))).toEqual([]);
    expect(await db.select().from(outboxMessages)).toEqual([]);

    abort = false;
    const transaction = db.transaction.bind(db);
    // Force a database retry after the hook and outbox have both written.
    const retry = vi.spyOn(db, 'transaction').mockImplementationOnce((work, options) =>
      transaction(async (tx) => {
        await work(tx);
        await tx.execute(sql`DO $$ BEGIN RAISE serialization_failure; END $$`);
        throw new Error('Missing serialization failure');
      }, options),
    );
    try {
      await erase(db, id, { actorUserId: null });
      expect(retry).toHaveBeenCalledTimes(2);
    } finally {
      retry.mockRestore();
    }
    const [first] = await db.select().from(outboxMessages);
    if (!first) throw new Error('Missing first erasure job');
    expect(await db.select().from(outboxMessages)).toHaveLength(1);
    await deliverCleanup(db, first.id);
    await erase(db, id, { actorUserId: null });
    const queued = await db.select().from(outboxMessages);
    expect(queued).toHaveLength(2);
    const second = queued.find((job) => job.id !== first.id);
    expect(second).toMatchObject({
      jobName: 'notification.dispatch',
      payload: { eventId },
      completedAt: null,
    });
    if (!second) throw new Error('Missing second erasure job');
    await deliverCleanup(db, second.id);
    expect(await readUser(id)).toMatchObject({
      anonymizedAt: expect.any(Date),
      fullName: 'Erased user',
    });
    expect(await readUser(relatedId)).toMatchObject({ fullName: 'Cleared by module' });
    expect(await db.select().from(events).where(eq(events.expertId, id))).toMatchObject([
      { type: 'user.erased' },
    ]);
    expect((await db.select().from(outboxMessages)).map(({ completedAt }) => completedAt)).toEqual([
      expect.any(Date),
      expect.any(Date),
    ]);
  } finally {
    await db.$client.end();
    await database.drop();
  }
});

it.each(['writer', 'erasure'] as const)(
  'serializes private recovery writes with %s first',
  async (first) => {
    const { createDb, ExpertErasedError, expertProfiles, lockExpertForPersonalData, newId, users } =
      await import('@aptura/db');
    const { createTestDatabase, loadTestEnv } = await import('@aptura/db/testing');
    const { eq, sql } = await import('drizzle-orm');
    const { createErasure } = await import('./erasure-hooks.js');
    const { vi } = await import('vitest');
    const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
    const db = createDb(database.url, { max: 1 });
    const writing = createDb(database.url, { max: 1 });
    const erasing = createDb(database.url, { max: 1 });
    const id = newId();
    let resume!: () => void;
    const wait = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let locked!: (pid: number) => void;
    const holding = new Promise<number>((resolve) => {
      locked = resolve;
    });
    const pauseInTx = async (tx: Tx) => {
      const [row] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      if (!row) throw new Error('Missing backend process ID');
      locked(row.pid);
      await wait;
    };
    const erase = createErasure([
      {
        name: 'test.slow_erasure',
        run: first === 'erasure' ? pauseInTx : async () => undefined,
      },
    ]);
    const remove = () => erase(erasing, id, { actorUserId: null }).catch((error: unknown) => error);
    try {
      await db.insert(users).values({
        id,
        email: `${id}@example.test`,
        role: 'expert',
        fullName: 'Race Test',
        passwordHash: 'test',
      });
      const lease = await acquireRecoveryLease(db, 'test.erasure_race', 60_000);
      if (lease === null) throw new Error('Missing race test lease');
      const fence = recoveryFence(writing, lease, new AbortController().signal);
      const write = () =>
        fence
          .write(async (tx) => {
            await lockExpertForPersonalData(tx, id);
            if (first === 'writer') await pauseInTx(tx);
            await tx
              .update(expertProfiles)
              .set({ headline: 'Late private detail' })
              .where(eq(expertProfiles.userId, id));
          })
          .catch((error: unknown) => error);
      const follower = first === 'writer' ? erasing : writing;
      const [backend] = await follower.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      if (backend === undefined) throw new Error('Missing follower backend');
      const lead = first === 'writer' ? write() : remove();
      let follow: Promise<unknown> | undefined;
      try {
        const pid = await Promise.race([
          holding,
          lead.then(() => {
            throw new Error('Leading transaction finished before reaching its gate');
          }),
        ]);
        follow = first === 'writer' ? remove() : write();
        await vi.waitFor(
          async () => {
            const [state] = await db.execute<{ blocked: boolean }>(sql`
            SELECT ${pid}::int = ANY (pg_blocking_pids(${backend.pid}::int)) AS blocked
          `);
            expect(state?.blocked).toBe(true);
          },
          { timeout: 5_000 },
        );
      } finally {
        resume();
        await Promise.all([lead, follow]);
      }
      expect(await lead).toBeUndefined();
      if (first === 'erasure') expect(await follow).toBeInstanceOf(ExpertErasedError);
      else expect(await follow).toBeUndefined();
      const [profile] = await db.select().from(expertProfiles).where(eq(expertProfiles.userId, id));
      expect(profile).toMatchObject({ headline: null });
      expect(await releaseRecoveryLease(db, lease)).toBe(true);
    } finally {
      resume();
      await Promise.all([db.$client.end(), writing.$client.end(), erasing.$client.end()]);
      await database.drop();
    }
  },
);

it('keeps signed evidence until its exact contract is approved and keeps one erasure event', async () => {
  const { contracts, createDb, events, files, newId } = await import('@aptura/db');
  const { seed } = await import('@aptura/db/seed');
  const { createTestDatabase, loadTestEnv } = await import('@aptura/db/testing');
  const { and, eq, isNotNull } = await import('drizzle-orm');
  const { createErasure } = await import('./erasure-hooks.js');
  const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  const db = createDb(database.url);
  try {
    await seed(db, { password: 'erasure-test-only' });
    const [signed] = await db
      .select({
        id: contracts.id,
        expertId: contracts.expertId,
        fileId: files.id,
      })
      .from(contracts)
      .innerJoin(files, eq(files.id, contracts.signedFileId))
      .where(isNotNull(contracts.signedAt))
      .limit(1);
    if (signed === undefined) throw new Error('Missing signed demo contract');
    const read = async () => {
      const [row] = await db
        .select({ release: contracts.holdReleasedAt, deleted: files.deletedAt })
        .from(contracts)
        .innerJoin(files, eq(files.id, contracts.signedFileId))
        .where(and(eq(contracts.id, signed.id), eq(files.id, signed.fileId)));
      return row;
    };

    // The existing ID-only job supplies a transport for the test hook. Both
    // transactions enqueue the same payload keyed to the signed contract.
    const beforeErase = vi.fn(async () => {});
    const erase = createErasure([
      {
        name: 'test.signed_cleanup',
        beforeErase,
        run: (_tx, { enqueueCleanup }) => {
          enqueueCleanup('notification.dispatch', { eventId: signed.id });
          return Promise.resolve();
        },
      },
    ]);
    await erase(db, signed.expertId, {
      actorUserId: null,
      keepSignedContracts: false,
      approvedSignedContractIds: [newId()],
    });
    expect(await read()).toEqual({ release: null, deleted: null });
    const [initial] = await db.select().from(outboxMessages);
    if (!initial) throw new Error('Missing hold cleanup job');
    await deliverCleanup(db, initial.id);
    const approval = {
      actorUserId: null,
      keepSignedContracts: false as const,
      approvedSignedContractIds: [signed.id],
    };
    await erase(db, signed.expertId, approval);
    const retired = await read();
    expect(retired).toEqual({ release: expect.any(Date), deleted: expect.any(Date) });
    const jobs = await db.select().from(outboxMessages);
    expect(jobs).toHaveLength(2);
    const releaseJob = jobs.find(({ id }) => id !== initial.id);
    if (!releaseJob) throw new Error('Missing release cleanup job');
    expect(releaseJob).toMatchObject({ completedAt: null, payload: initial.payload });
    await deliverCleanup(db, releaseJob.id);
    await erase(db, signed.expertId, approval);
    expect(await read()).toEqual(retired);
    expect(beforeErase).toHaveBeenCalledTimes(1);
    expect(beforeErase).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actorUserId: null }),
    );
    expect(await db.select().from(outboxMessages)).toHaveLength(3);
    expect(
      await db
        .select()
        .from(events)
        .where(and(eq(events.expertId, signed.expertId), eq(events.type, 'user.erased'))),
    ).toHaveLength(1);
  } finally {
    await db.$client.end();
    await database.drop();
  }
});

async function withAssignment(
  work: (db: Db, url: string, fixture: AssignmentFixture) => Promise<void>,
) {
  const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  const db = createDb(database.url);
  try {
    await work(db, database.url, await seedAssignment(db));
  } finally {
    await db.$client.end();
    await database.drop();
  }
}

type AssignmentFixture = Awaited<ReturnType<typeof seedAssignment>>;

async function seedAssignment(db: Db) {
  const [expertId, otherUserId] = [newId(), newId()];
  const opsIds: [string, string] = [newId(), newId()];
  const [assignerId, actorUserId] = opsIds.sort();
  const [projectId, assignmentId, fileId] = [newId(), newId(), newId()];
  await db.insert(users).values(
    [expertId, actorUserId, assignerId, otherUserId].map((id): typeof users.$inferInsert => ({
      id,
      role: id === actorUserId || id === assignerId ? 'ops' : 'expert',
      email: `${id}@example.test`,
      fullName: 'Test User',
      passwordHash: 'test',
    })),
  );
  await db.insert(projects).values({ id: projectId, createdBy: actorUserId, name: 'Test project' });
  await db.insert(projectAssignments).values({
    id: assignmentId,
    projectId,
    expertId,
    assignedBy: assignerId,
    roleTitle: 'Test role',
  });
  await db.insert(files).values({
    id: fileId,
    ownerUserId: expertId,
    kind: 'document',
    storageKey: `document/${expertId}/${fileId}`,
    sizeBytes: 1,
    contentType: 'application/pdf',
    uploadedAt: new Date(),
  });

  const readAssignment = async () =>
    (await db.select().from(projectAssignments).where(eq(projectAssignments.id, assignmentId)))[0];
  const readUser = async () => (await db.select().from(users).where(eq(users.id, expertId)))[0];
  const lockAssignment = async (tx: Tx) => {
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('no key update');
    await tx
      .select({ id: expertProfiles.userId })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expertId))
      .for('no key update');
    const [assignment] = await tx
      .select({
        applicationId: projectAssignments.applicationId,
        assignedBy: projectAssignments.assignedBy,
        expertId: projectAssignments.expertId,
        offerId: projectAssignments.offerId,
        projectId: projectAssignments.projectId,
        removedBy: projectAssignments.removedBy,
      })
      .from(projectAssignments)
      .where(eq(projectAssignments.id, assignmentId))
      .for('no key update');
    expect(assignment).toEqual({
      applicationId: null,
      assignedBy: assignerId,
      expertId,
      offerId: null,
      projectId,
      removedBy: null,
    });
  };
  // The foundation has no assignment event. Exercise the real registry, actor,
  // expert, subject and outbox checks using a registered expert-timeline event.
  const record = (tx: Tx, verifiedActorId: string | null) =>
    recordEvent(tx, {
      actor: verifiedActorId === null ? null : { id: verifiedActorId, role: 'ops' },
      type: 'file.viewed',
      subjectType: 'file',
      subjectId: fileId,
      expertId,
      payload: { fileId, purpose: 'document_review' },
    });
  const hook = {
    name: 'test.assignment_erasure',
    discoverUsers: async () => ({ keyShare: [assignerId], share: [otherUserId] }),
    async beforeErase(tx, input) {
      await lockAssignment(tx);
      await tx
        .update(projectAssignments)
        .set({ status: 'completed', endedAt: sql`now()` })
        .where(eq(projectAssignments.id, assignmentId));
      await record(tx, input.actorUserId);
    },
    async run() {},
  } satisfies NamedErasureHook;
  return {
    expertId,
    actorUserId,
    assignerId,
    otherUserId,
    projectId,
    assignmentId,
    readAssignment,
    readUser,
    lockAssignment,
    record,
    hook,
  };
}

it('locks planned users, checks isolation, then runs beforeErase, core writes, run and the audit event', () =>
  withAssignment(async (db, _url, fixture) => {
    const trace: string[] = [];
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementation((work, options) =>
      transaction(async (tx) => {
        const session = tx._.session;
        const prepare = session.prepareQuery.bind(session);
        const statements = vi.spyOn(session, 'prepareQuery').mockImplementation((...args) => {
          const query = prepare(...args);
          const { sql, params } = query.getQuery();
          if (!trace.includes('beforeErase')) {
            if (/^select .* from "users" .* for /i.test(sql)) {
              trace.push(...params.filter((value): value is string => typeof value === 'string'));
            } else if (sql.includes('current_setting')) trace.push('isolation checked');
            else if (
              /^(update|insert|delete)\b|\bfor (?:no key update|update|share|key share)\b/i.test(
                sql,
              )
            )
              trace.push('unexpected early write or lock');
          } else if (!trace.includes('core writes') && sql.endsWith(' for no key update')) {
            const table = / from "([^"]+)"/.exec(sql)?.[1];
            if (table !== undefined) trace.push(table);
          }
          if (sql.startsWith('update "users"')) trace.push('core writes');
          if (sql.startsWith('insert into "events"') && params.includes('user.erased'))
            trace.push('user.erased');
          return query;
        });
        try {
          return await work(tx);
        } finally {
          statements.mockRestore();
        }
      }, options),
    );
    const erase = createErasure([
      {
        ...fixture.hook,
        async beforeErase(tx, input) {
          expect(input).toEqual({
            expertId: fixture.expertId,
            actorUserId: fixture.actorUserId,
            keepSignedContracts: true,
            approvedSignedContractIds: [],
          });
          trace.push('beforeErase');
          await fixture.hook.beforeErase(tx, input);
        },
        async run(tx) {
          trace.push('run');
          const [expert] = await tx.select().from(users).where(eq(users.id, fixture.expertId));
          expect(expert?.anonymizedAt).toBeInstanceOf(Date);
          await expect(fixture.record(tx, fixture.actorUserId)).rejects.toBeInstanceOf(
            ExpertErasedError,
          );
        },
      },
    ]);
    try {
      await erase(db, fixture.expertId, { actorUserId: fixture.actorUserId });
    } finally {
      spy.mockRestore();
    }
    expect(trace).toEqual([
      ...[fixture.expertId, fixture.actorUserId, fixture.assignerId, fixture.otherUserId].sort(),
      'isolation checked',
      'beforeErase',
      'projects',
      'expert_profiles',
      'project_assignments',
      'core writes',
      'run',
      'user.erased',
    ]);
    expect(await fixture.readAssignment()).toMatchObject({
      status: 'completed',
      endedAt: expect.any(Date),
      roleTitle: null,
    });
    expect(await fixture.readUser()).toMatchObject({ anonymizedAt: expect.any(Date) });
    const savedEvents = await db.select().from(events);
    expect(savedEvents).toHaveLength(2);
    const saved = savedEvents.find(({ type }) => type === 'file.viewed');
    expect(saved).toMatchObject({ actorUserId: fixture.actorUserId, expertId: fixture.expertId });
    expect(savedEvents).toContainEqual(expect.objectContaining({ type: 'user.erased' }));
    expect(await db.select().from(outboxMessages)).toMatchObject([
      { jobName: 'notification.dispatch', payload: { eventId: saved?.id } },
    ]);
  }));

it.each(['beforeErase', 'core', 'run'] as const)(
  'rolls back assignment, events and erasure after a %s failure',
  (phase) =>
    withAssignment(async (db, _url, fixture) => {
      if (phase === 'core') {
        await db.execute(sql`
          CREATE FUNCTION test_fail_erasure() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            RAISE EXCEPTION 'private core failure'
              USING ERRCODE = 'P7001', CONSTRAINT = 'test_fail_erasure';
          END; $$
        `);
        await db.execute(sql`
          CREATE TRIGGER test_fail_erasure BEFORE UPDATE ON expert_profiles
          FOR EACH ROW EXECUTE FUNCTION test_fail_erasure()
        `);
      }
      const saved = vi.fn();
      const beforeErase = vi.fn<NonNullable<NamedErasureHook['beforeErase']>>(async (tx, input) => {
        await fixture.hook.beforeErase(tx, input);
        saved();
        if (phase === 'beforeErase') throw new Error('private hook failure');
      });
      const run = vi.fn<NamedErasureHook['run']>(async () => {
        if (phase === 'run') throw new Error('private hook failure');
      });
      const erase = createErasure([{ ...fixture.hook, beforeErase, run }]);
      const transaction = db.transaction.bind(db);
      let failure: ReturnType<typeof findDatabaseError>;
      const attempt = vi.spyOn(db, 'transaction').mockImplementation(async (work, options) => {
        try {
          return await transaction(work, options);
        } catch (error) {
          failure = findDatabaseError(error);
          throw error;
        }
      });
      try {
        const result = erase(db, fixture.expertId, { actorUserId: fixture.actorUserId });
        await expect(result).rejects.toThrow(/^Erasure could not be completed$/);
        await expect(result).rejects.not.toHaveProperty('cause');
      } finally {
        attempt.mockRestore();
      }
      expect(beforeErase).toHaveBeenCalledTimes(1);
      expect(saved).toHaveBeenCalledTimes(1);
      if (phase === 'core') {
        expect(failure).toEqual({ sqlState: 'P7001', constraint: 'test_fail_erasure' });
      }
      expect(run).toHaveBeenCalledTimes(phase === 'run' ? 1 : 0);
      expect(await fixture.readAssignment()).toMatchObject({
        status: 'active',
        endedAt: null,
        roleTitle: 'Test role',
      });
      expect(await fixture.readUser()).toMatchObject({ anonymizedAt: null });
      expect(await db.select().from(events)).toEqual([]);
      expect(await db.select().from(outboxMessages)).toEqual([]);
    }),
);

it('reruns beforeErase in a fresh transaction after a database retry and skips it on repeat erasure', () =>
  withAssignment(async (db, _url, fixture) => {
    const beforeErase = vi.fn(fixture.hook.beforeErase);
    const run = vi.fn(fixture.hook.run);
    const erase = createErasure([{ ...fixture.hook, beforeErase, run }]);
    const transaction = db.transaction.bind(db);
    const retry = vi.spyOn(db, 'transaction').mockImplementationOnce((work, options) =>
      transaction(async (tx) => {
        await work(tx);
        await tx.execute(sql`DO $$ BEGIN RAISE serialization_failure; END $$`);
        throw new Error('Missing serialization failure');
      }, options),
    );
    try {
      await erase(db, fixture.expertId, { actorUserId: fixture.actorUserId });
      expect(retry).toHaveBeenCalledTimes(2);
    } finally {
      retry.mockRestore();
    }
    await erase(db, fixture.expertId, { actorUserId: fixture.actorUserId });
    expect(beforeErase).toHaveBeenCalledTimes(2);
    expect(beforeErase.mock.calls[0]?.[0]).not.toBe(beforeErase.mock.calls[1]?.[0]);
    expect(run).toHaveBeenCalledTimes(3);
    expect(await fixture.readAssignment()).toMatchObject({ status: 'completed' });
    expect((await db.select().from(events)).map(({ type }) => type).sort()).toEqual([
      'file.viewed',
      'user.erased',
    ]);
    expect(await db.select().from(outboxMessages)).toHaveLength(1);
  }));

it.each(['role', 'actor', 'isolation'] as const)(
  'skips beforeErase when the %s check fails',
  (check) =>
    withAssignment(async (db, _url, fixture) => {
      const beforeErase = vi.fn(async () => {});
      const run = vi.fn(async () => {});
      const erase = createErasure([{ ...fixture.hook, beforeErase, run }]);
      const transaction = db.transaction.bind(db);
      const spy = vi.spyOn(db, 'transaction');
      if (check === 'isolation') {
        spy.mockImplementation((work) => transaction(work, { isolationLevel: 'repeatable read' }));
      }
      try {
        await expect(
          erase(db, check === 'role' ? fixture.actorUserId : fixture.expertId, {
            actorUserId: check === 'actor' ? fixture.otherUserId : fixture.actorUserId,
          }),
        ).rejects.toThrow(/^Erasure could not be completed$/);
      } finally {
        spy.mockRestore();
      }
      expect(beforeErase).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(await fixture.readUser()).toMatchObject({ anonymizedAt: null });
      expect(await db.select().from(events)).toEqual([]);
    }),
);

it.each(['erasure', 'writer'] as const)(
  'waits on the expert lock with %s first before taking project and assignment locks',
  (first) =>
    withAssignment(async (db, url, fixture) => {
      const discoverUsers = vi.fn(fixture.hook.discoverUsers);
      const erase = createErasure([{ ...fixture.hook, discoverUsers }]);
      const eraseExpert = (db: Db) =>
        erase(db, fixture.expertId, { actorUserId: fixture.actorUserId });
      const writer = (db: Db) =>
        db.transaction(
          async (tx) => {
            const [expert] = await tx
              .select({ anonymizedAt: users.anonymizedAt })
              .from(users)
              .where(eq(users.id, fixture.expertId))
              .for('no key update');
            if (expert === undefined) throw new Error('Missing race expert');
            if (expert.anonymizedAt !== null) return 'erased';
            await fixture.lockAssignment(tx);
            await tx
              .update(projectAssignments)
              .set({ roleTitle: 'Written before erasure' })
              .where(eq(projectAssignments.id, fixture.assignmentId));
            return 'written';
          },
          { isolationLevel: 'read committed' },
        );

      if (first === 'erasure') {
        const [, result] = await lockRace(
          { db, url },
          {
            first: eraseExpert,
            pauseAfter: userForUpdate,
            userId: fixture.expertId,
            second: writer,
            waitsOn: /select .* from "users" .* for no key update$/i,
          },
        );
        expect(result).toBe('erased');
      } else {
        const [result] = await lockRace(
          { db, url },
          {
            first: writer,
            pauseAfter: /select .* from "project_assignments" .* for no key update$/i,
            second: eraseExpert,
            waitsOn: userForUpdate,
          },
        );
        expect(result).toBe('written');
      }
      expect(discoverUsers).toHaveBeenCalledTimes(1);
      expect(await fixture.readAssignment()).toMatchObject({
        status: 'completed',
        roleTitle: null,
      });
      expect(await fixture.readUser()).toMatchObject({ anonymizedAt: expect.any(Date) });
      expect((await db.select().from(events)).map(({ type }) => type).sort()).toEqual([
        'file.viewed',
        'user.erased',
      ]);
    }),
);

it.each(['planned', 'unplanned'] as const)(
  'waits at the expected statement with a %s assigner',
  (plan) =>
    withAssignment(async (db, url, fixture) => {
      const { actorUserId, assignerId, expertId, hook } = fixture;
      const beforeEraseFinished = vi.fn();
      const erase = createErasure([
        {
          ...hook,
          ...(plan === 'unplanned' && { discoverUsers: async () => ({}) }),
          async beforeErase(tx, input) {
            await hook.beforeErase(tx, input);
            beforeEraseFinished();
          },
        },
      ]);

      await lockRace(
        { db, url },
        {
          first: (writer) =>
            writer.transaction(async (tx) => {
              await tx
                .select({ id: users.id })
                .from(users)
                .where(eq(users.id, assignerId))
                .for('update');
              // Only the safe case needs the writer to take the actor next. In
              // the unsafe case, release the assigner after observing the FK wait.
              if (plan === 'planned') {
                await tx
                  .select({ id: users.id })
                  .from(users)
                  .where(eq(users.id, actorUserId))
                  .for('update');
              }
            }),
          pauseAfter: userForUpdate,
          userId: assignerId,
          async second(erasing) {
            const attempts = vi.spyOn(erasing, 'transaction');
            await erase(erasing, expertId, { actorUserId });
            expect(attempts).toHaveBeenCalledTimes(1);
          },
          // In the unsafe case the first UPDATE and event have finished. The
          // second UPDATE rechecks assigned_by even though it did not change.
          waitsOn:
            plan === 'planned'
              ? /select .* from "users" .* for key share$/i
              : /^update "project_assignments" set "role_title"/i,
          async inspectWhileBlocked() {
            expect(beforeEraseFinished).toHaveBeenCalledTimes(plan === 'planned' ? 0 : 1);
          },
          async inspectFirst() {
            if (plan === 'planned') {
              await expect(
                db.execute(
                  sql`SELECT id FROM users WHERE id = ${actorUserId} FOR KEY SHARE NOWAIT`,
                ),
              ).rejects.toSatisfy(
                (error: unknown) => findDatabaseError(error)?.sqlState === '55P03',
              );
            }
          },
        },
      );

      expect(beforeEraseFinished).toHaveBeenCalledTimes(1);
      expect(await fixture.readAssignment()).toMatchObject({
        status: 'completed',
        roleTitle: null,
      });
      expect(await fixture.readUser()).toMatchObject({ anonymizedAt: expect.any(Date) });
    }),
);

it.each(['first', 'repeat'] as const)(
  'serializes erasures sharing a project and signal with the %s erasure leading',
  (lead) =>
    withAssignment(async (db, url, fixture) => {
      const { actorUserId, assignerId, expertId, hook, otherUserId: repeatId, projectId } = fixture;
      const signalId = newId();
      await db.insert(projectAssignments).values({
        projectId,
        expertId: repeatId,
        assignedBy: assignerId,
        status: 'completed',
        endedAt: sql`now()`,
      });
      await db.insert(integritySignals).values({
        id: signalId,
        expertId: repeatId,
        relatedExpertId: expertId,
        kind: 'duplicate_email',
        evidence: { test: true },
      });
      await createErasure([])(db, repeatId, { actorUserId });

      const beforeErase = vi.fn(hook.beforeErase);
      const run = vi.fn<NamedErasureHook['run']>(async (tx, input) => {
        const [expert] = await tx.select().from(users).where(eq(users.id, input.expertId));
        expect(expert?.anonymizedAt).toBeInstanceOf(Date);
      });
      const erase = createErasure([
        { ...hook, discoverUsers: async () => ({ keyShare: [assignerId] }), beforeErase, run },
      ]);
      const eraseOnce = (id: string) => async (erasing: Db) => {
        const attempts = vi.spyOn(erasing, 'transaction');
        await erase(erasing, id, { actorUserId });
        expect(attempts).toHaveBeenCalledTimes(1);
      };
      const [leadingId, followingId] =
        lead === 'first' ? [expertId, repeatId] : [repeatId, expertId];
      const signalLock = /select .* from "integrity_signals" .* for no key update$/i;
      let projectProbe: string | undefined;
      await lockRace(
        { db, url },
        {
          first: eraseOnce(leadingId),
          pauseAfter: signalLock,
          second: eraseOnce(followingId),
          waitsOn: signalLock,
          async inspectWhileBlocked() {
            // The first erasure holds the project in either order, including
            // when it is waiting on the signal held by the repeat erasure. Check the
            // result after the race: erasure would hide a failed assertion here.
            projectProbe = await db
              .select({ id: projects.id })
              .from(projects)
              .where(eq(projects.id, projectId))
              .for('no key update', { noWait: true })
              .then(
                () => 'not locked',
                (error: unknown) => findDatabaseError(error)?.sqlState,
              );
          },
        },
      );
      expect(projectProbe).toBe('55P03');

      expect(beforeErase.mock.calls.map(([, input]) => input.expertId)).toEqual([expertId]);
      expect(run.mock.calls.map(([, input]) => input.expertId)).toEqual([leadingId, followingId]);
      expect(await fixture.readAssignment()).toMatchObject({
        status: 'completed',
        roleTitle: null,
      });
      expect(await fixture.readUser()).toMatchObject({ anonymizedAt: expect.any(Date) });
      const [signal] = await db
        .select()
        .from(integritySignals)
        .where(eq(integritySignals.id, signalId));
      expect(signal).toMatchObject({ evidence: {}, resolutionNote: null });
      const audit = await db
        .select({ expertId: events.expertId })
        .from(events)
        .where(eq(events.type, 'user.erased'));
      expect(audit.map((row) => row.expertId).sort()).toEqual([expertId, repeatId].sort());
    }),
);
