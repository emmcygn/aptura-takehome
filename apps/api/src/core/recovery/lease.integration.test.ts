import {
  acquireRecoveryLease,
  createDb,
  fakePdfArtifacts,
  newId,
  releaseRecoveryLease,
  renewRecoveryLease,
  users,
  type Db,
} from '@aptura/db';
import { createTestDatabase, loadTestEnv } from '@aptura/db/testing';
import { eq, sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { cleanUpFakePdfs } from '../cleanup.js';
import { recoveryFence } from './fence.js';

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const name = 'test.stale_writer';

it('uses the database clock, takes over an expired lease, and rolls back a stale write', async () => {
  const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  const a = createDb(database.url, { max: 1 });
  const b = createDb(database.url, { max: 1 });
  const id = newId();
  const setExpired = (db: Db) =>
    db.execute(sql`
    UPDATE public.recovery_leases SET expires_at = clock_timestamp() - interval '1 second'
    WHERE name = ${name}
  `);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(86_400_000);
  try {
    const original = await acquireRecoveryLease(a, name, 60_000);
    if (original === null) throw new Error('Missing first lease');
    const [state] = await b.execute<{ live: boolean }>(sql`
      SELECT expires_at > clock_timestamp() AND expires_at < clock_timestamp() + interval '61 seconds'
        AS live FROM public.recovery_leases WHERE name = ${name}
    `);
    expect(state?.live).toBe(true);
    clock.mockReturnValue(Date.UTC(2099, 0, 1));
    expect(await acquireRecoveryLease(b, name, 60_000)).toBeNull();
    expect(await renewRecoveryLease(a, original, 60_000)).toBe(true);
    clock.mockRestore();

    const resume = gate();
    const started = gate();
    const stale = recoveryFence(a, original, new AbortController().signal)
      .write(async (tx) => {
        await tx.insert(users).values({
          id,
          email: 'late@example.test',
          role: 'expert',
          fullName: 'Late Writer',
          passwordHash: 'test',
        });
        started.open();
        await resume.promise;
      })
      .catch((error: unknown) => error);

    const takeover = await (async () => {
      try {
        await Promise.race([
          started.promise,
          stale.then(() => {
            throw new Error('Stale writer finished before reaching its gate');
          }),
        ]);
        await setExpired(b);
        expect(await renewRecoveryLease(b, original, 60_000)).toBe(false);
        expect(await releaseRecoveryLease(b, original)).toBe(false);
        return await acquireRecoveryLease(b, name, 60_000);
      } finally {
        resume.open();
      }
    })();
    if (takeover === null) throw new Error('Missing replacement lease');
    expect(takeover.token).not.toBe(original.token);
    expect(await stale).toMatchObject({ name: 'RecoveryLeaseLostError' });
    expect(await a.select().from(users).where(eq(users.id, id))).toEqual([]);
    expect(await releaseRecoveryLease(a, original)).toBe(false);
    expect(await renewRecoveryLease(b, takeover, 60_000)).toBe(true);
    expect(await releaseRecoveryLease(b, takeover)).toBe(true);
  } finally {
    clock.mockRestore();
    await Promise.all([a.$client.end(), b.$client.end()]);
    await database.drop();
  }
});

it('checks expiry after waiting on the lease row and never saves through the wait', async () => {
  const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  const owner = createDb(database.url, { max: 1 });
  const writer = createDb(database.url, { max: 1 });
  const observer = createDb(database.url, { max: 1 });
  const id = newId();
  let saved: Promise<unknown> | undefined;
  try {
    const [writerBackend] = await writer.execute<{ pid: number }>(
      sql`SELECT pg_backend_pid() AS pid`,
    );
    if (writerBackend === undefined) throw new Error('Missing writer backend');
    const lease = await acquireRecoveryLease(owner, name, 5_000);
    if (lease === null) throw new Error('Missing recovery lease');
    await owner.transaction(async (tx) => {
      // This transaction holds only the target lease row. Leave the tuple
      // unchanged so a concurrent update cannot cause an expiry recheck.
      const held = await tx.execute(sql`SELECT name FROM public.recovery_leases
        WHERE name = ${lease.name} AND token = ${lease.token}::uuid FOR UPDATE`);
      expect(held).toHaveLength(1);
      const [holder] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      if (holder === undefined) throw new Error('Missing lock holder');
      saved = recoveryFence(writer, lease, new AbortController().signal)
        .write(async (work) => {
          await work.insert(users).values({
            id,
            email: 'waiting@example.test',
            role: 'expert',
            fullName: 'Waiting Writer',
            passwordHash: 'test',
          });
        })
        .catch((error: unknown) => error);
      const state = async () => {
        const [row] = await observer.execute<{ blocked: boolean; live: boolean }>(sql`
          SELECT ${holder.pid}::int = ANY (pg_blocking_pids(${writerBackend.pid}::int)) AS blocked,
            expires_at > clock_timestamp() AS live
          FROM public.recovery_leases WHERE name = ${lease.name} AND token = ${lease.token}::uuid
        `);
        return row;
      };
      await vi.waitFor(async () => expect(await state()).toEqual({ blocked: true, live: true }), {
        timeout: 4_500,
      });
      await vi.waitFor(async () => expect(await state()).toEqual({ blocked: true, live: false }), {
        timeout: 7_000,
      });
    });
    expect(await saved).toMatchObject({ name: 'RecoveryLeaseLostError' });
    expect(await owner.select().from(users).where(eq(users.id, id))).toEqual([]);
  } finally {
    await saved;
    await Promise.all([owner.$client.end(), writer.$client.end(), observer.$client.end()]);
    await database.drop();
  }
});

it('keeps a committed checkpoint when the worker crashes before releasing its lease', async () => {
  const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  const old = createDb(database.url, { max: 1 });
  const next = createDb(database.url, { max: 1 });
  const id = newId();
  try {
    const lease = await acquireRecoveryLease(old, name, 60_000);
    if (lease === null) throw new Error('Missing recovery lease');
    await recoveryFence(old, lease, new AbortController().signal).write(async (tx) => {
      await tx.insert(users).values({
        id,
        email: 'committed@example.test',
        role: 'expert',
        fullName: 'Committed Writer',
        passwordHash: 'test',
      });
    });
    // Simulate an exit after commit, with the same absence of a release as SIGKILL.
    await old.$client.end();
    expect(await acquireRecoveryLease(next, name, 60_000)).toBeNull();
    await next.execute(
      sql`UPDATE recovery_leases SET expires_at = clock_timestamp() WHERE name = ${name}`,
    );
    expect(await acquireRecoveryLease(next, name, 60_000)).toMatchObject({ name });
    expect(await next.select({ id: users.id }).from(users).where(eq(users.id, id))).toEqual([
      { id },
    ]);
  } finally {
    await Promise.all([old.$client.end(), next.$client.end()]);
    await database.drop();
  }
});

it.each(['claim', 'extension', 'successful finish', 'failed finish'] as const)(
  'rolls back a stale fake PDF %s without changing the claim',
  async (stage) => {
    const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
    const worker = createDb(database.url, { max: 1 });
    const observer = createDb(database.url, { max: 1 });
    const key = 'document/contracts/fenced-test.pdf';
    const readClaim = () =>
      observer.select().from(fakePdfArtifacts).where(eq(fakePdfArtifacts.storageKey, key));
    try {
      await observer.insert(fakePdfArtifacts).values({
        storageKey: key,
        envelopeRef: 'fake-env-test',
        uploadUntil: new Date(0),
        nextCleanupAt: new Date(0),
        canPromote: true,
        retryDelete: false,
      });
      const lease = await acquireRecoveryLease(worker, name, 60_000);
      if (lease === null) throw new Error('Missing recovery lease');
      let beforeLoss = await readClaim();
      const expire = async () => {
        beforeLoss = await readClaim();
        expect(beforeLoss).toHaveLength(1);
        const expired = await observer.execute(sql`
          UPDATE public.recovery_leases SET expires_at = clock_timestamp()
          WHERE name = ${lease.name} AND token = ${lease.token}::uuid RETURNING name
        `);
        expect(expired).toHaveLength(1);
      };
      const blob = {
        head: vi.fn(async () => {
          if (stage === 'extension') await expire();
          return { sizeBytes: 1, contentType: 'application/pdf' };
        }),
        delete: vi.fn(async () => {
          await expire();
          if (stage === 'failed finish') throw new Error('Storage failed');
        }),
      };
      if (stage === 'claim') await expire();
      const signal = new AbortController().signal;
      await expect(
        cleanUpFakePdfs(worker, blob, signal, recoveryFence(worker, lease, signal)),
      ).rejects.toMatchObject({ name: 'RecoveryLeaseLostError' });
      expect(await readClaim()).toEqual(beforeLoss);
      expect(blob.head).toHaveBeenCalledTimes(stage === 'claim' ? 0 : 1);
      expect(blob.delete).toHaveBeenCalledTimes(stage === 'claim' || stage === 'extension' ? 0 : 1);
    } finally {
      await Promise.all([worker.$client.end(), observer.$client.end()]);
      await database.drop();
    }
  },
);
