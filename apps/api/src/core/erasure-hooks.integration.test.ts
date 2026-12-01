import { acquireRecoveryLease, releaseRecoveryLease, type Tx } from '@aptura/db';
import { recoveryFence } from './recovery/fence.js';
import { expect, it } from 'vitest';

it('keeps a failed module hook, its queued work and core erasure in one transaction', async () => {
  const { createDb, events, newId, outboxMessages, users } = await import('@aptura/db');
  const { createTestDatabase, loadTestEnv } = await import('@aptura/db/testing');
  const { eq } = await import('drizzle-orm');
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
    await erase(db, id, { actorUserId: null });
    await erase(db, id, { actorUserId: null });
    expect(await readUser(id)).toMatchObject({
      anonymizedAt: expect.any(Date),
      fullName: 'Erased user',
    });
    expect(await readUser(relatedId)).toMatchObject({ fullName: 'Cleared by module' });
    expect(await db.select().from(events).where(eq(events.expertId, id))).toMatchObject([
      { type: 'user.erased' },
    ]);
    expect(await db.select().from(outboxMessages)).toMatchObject([
      { jobName: 'notification.dispatch', payload: { eventId } },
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
  const { eraseExpert } = await import('./erasure-hooks.js');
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

    await eraseExpert(db, signed.expertId, {
      actorUserId: null,
      keepSignedContracts: false,
      approvedSignedContractIds: [newId()],
    });
    expect(await read()).toEqual({ release: null, deleted: null });
    const approval = {
      actorUserId: null,
      keepSignedContracts: false as const,
      approvedSignedContractIds: [signed.id],
    };
    await eraseExpert(db, signed.expertId, approval);
    const retired = await read();
    expect(retired).toEqual({ release: expect.any(Date), deleted: expect.any(Date) });
    await eraseExpert(db, signed.expertId, approval);
    expect(await read()).toEqual(retired);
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
