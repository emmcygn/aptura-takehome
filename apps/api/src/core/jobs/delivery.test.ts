import { events, jobDedupeKeys, outboxMessages, processedJobs, type Db, type Tx } from '@aptura/db';
import { MemoryQueue, type Queue } from '@aptura/ports';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { silentLogger } from '../../testing/logger.js';
import { recordEvent } from '../events/record-event.js';
import { applyOnce } from './apply-once.js';
import { PgDedupeStore } from './dedupe-store.js';
import { enqueueInTx } from './outbox.js';
import { claimDue, markFailed, markSent, relayOnce, runRelay, type RelayDeps } from './relay.js';

const database = useTestDatabase();
const ID = '01936f3e-7b1a-7c3d-8e4f-0123456789ab';
const LEASE_MS = 30_000;

let db: Db;

beforeEach(async () => {
  db = database.db;
  await db.delete(outboxMessages);
  await db.delete(processedJobs);
  await db.delete(jobDedupeKeys);
});

interface Sent {
  name: string;
  payload: unknown;
  jobId: string | undefined;
}

/** Records what is sent; `onSend` can fail it or run something in the middle. */
class RecordingQueue extends MemoryQueue {
  readonly sent: Sent[] = [];
  onSend: () => Promise<void> = () => Promise.resolve();

  override enqueue: Queue['enqueue'] = async (name, payload, opts) => {
    await this.onSend();
    this.sent.push({ name, payload, jobId: opts?.jobId });
  };
}

const relayDeps = (queue: Queue): RelayDeps => ({
  db,
  queue,
  log: silentLogger,
  leaseMs: LEASE_MS,
  pollIntervalMs: 5,
});

const enqueue = (eventId = ID) =>
  db.transaction((tx) => enqueueInTx(tx, 'notification.dispatch', { eventId }));

const makeEverythingDue = () =>
  db.update(outboxMessages).set({ nextAttemptAt: sql`now() - interval '1 second'` });

async function onlyRow() {
  const rows = await db.select().from(outboxMessages);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe('recordEvent', () => {
  const uploaded = (expertId: string) =>
    ({
      actor: { id: expertId, role: 'expert' },
      type: 'file.uploaded',
      subjectType: 'file',
      subjectId: ID,
      expertId,
      payload: { kind: 'cv' },
    }) as const;

  const eventsOf = (expertId: string) =>
    db.select().from(events).where(eq(events.expertId, expertId));

  it('writes the event and its notification.dispatch job together', async () => {
    const expert = await insertUser(db, 'expert');

    const eventId = await db.transaction((tx) => recordEvent(tx, uploaded(expert.id)));

    expect(await eventsOf(expert.id)).toMatchObject([
      { id: eventId, actorUserId: expert.id, actorRole: 'expert', payload: { kind: 'cv' } },
    ]);
    expect(await onlyRow()).toMatchObject({
      jobName: 'notification.dispatch',
      payload: { eventId },
      sentAt: null,
    });
  });

  it('leaves no event and no job when the transaction rolls back', async () => {
    const expert = await insertUser(db, 'expert');

    await expect(
      db.transaction(async (tx) => {
        await recordEvent(tx, uploaded(expert.id));
        throw new Error('the state change failed');
      }),
    ).rejects.toThrow('the state change failed');

    expect(await eventsOf(expert.id)).toEqual([]);
    expect(await db.select().from(outboxMessages)).toEqual([]);
  });

  it('takes the state change down with it when the event cannot be written', async () => {
    const expert = await insertUser(db, 'expert');
    const changed = { poolStatus: 'paused' as const };

    await expect(
      db.transaction(async (tx) => {
        await tx.execute(
          sql`UPDATE expert_profiles SET pool_status = ${changed.poolStatus} WHERE user_id = ${expert.id}`,
        );
        // Not an expert: the foreign key refuses the event.
        await recordEvent(tx, { ...uploaded(expert.id), expertId: ID });
      }),
    ).rejects.toThrow();

    const [profile] = await db.execute<{ pool_status: string }>(
      sql`SELECT pool_status FROM expert_profiles WHERE user_id = ${expert.id}`,
    );
    expect(profile?.pool_status).toBe('active');
  });

  it('records the system as the actor when there is none', async () => {
    const expert = await insertUser(db, 'expert');

    await db.transaction((tx) => recordEvent(tx, { ...uploaded(expert.id), actor: null }));

    expect(await eventsOf(expert.id)).toMatchObject([{ actorUserId: null, actorRole: 'system' }]);
  });

  it('rejects bad events before writing anything, so the transaction can go on', async () => {
    const expert = await insertUser(db, 'expert');
    // What untyped code could send.
    const record = recordEvent as (tx: Tx, event: unknown) => Promise<string>;
    const good = uploaded(expert.id);

    await db.transaction(async (tx) => {
      await expect(record(tx, { ...good, type: 'file.imagined' })).rejects.toThrow(
        /"file\.imagined" is not registered/,
      );
      await expect(
        record(tx, { ...good, payload: { kind: 'cv', filename: 'ines-castillo.pdf' } }),
      ).rejects.toThrow(/1 unknown field/);
      await expect(record(tx, { ...good, payload: { kind: 'Ines' } })).rejects.toThrow(/kind/);
      await expect(record(tx, { ...good, payload: undefined })).rejects.toThrow(/kind/);
      await expect(record(tx, { ...good, subjectType: 'user' })).rejects.toThrow(/subject type/);
      // A failed statement would have aborted the transaction; this still works.
      await tx.execute(sql`SELECT 1`);
    });

    expect(await eventsOf(expert.id)).toEqual([]);
    expect(await db.select().from(outboxMessages)).toEqual([]);
  });

  it('only takes registered types, with their own payload and subject', () => {
    type Input = Parameters<typeof recordEvent<'file.uploaded'>>[1];
    expectTypeOf<Input['subjectType']>().toEqualTypeOf<'file'>();
    expectTypeOf<'file.imagined'>().not.toExtend<Parameters<typeof recordEvent>[1]['type']>();
  });
});

describe('enqueueInTx', () => {
  it('rejects an unknown job and a payload with anything but its declared ids', async () => {
    const add = enqueueInTx as (tx: Tx, name: string, payload: unknown) => Promise<unknown>;

    await db.transaction(async (tx) => {
      await expect(add(tx, 'job.imagined', {})).rejects.toThrow(
        /"job\.imagined" is not registered/,
      );
      await expect(
        add(tx, 'notification.dispatch', { eventId: ID, email: 'ines@example.com' }),
      ).rejects.toThrow(/1 unknown field/);
      await tx.execute(sql`SELECT 1`);
    });

    expect(await db.select().from(outboxMessages)).toEqual([]);
  });

  it('holds a delayed job back, and rejects an impossible delay', async () => {
    const queue = new RecordingQueue();
    await db.transaction((tx) =>
      enqueueInTx(tx, 'notification.dispatch', { eventId: ID }, { delaySeconds: 3600 }),
    );

    await relayOnce(relayDeps(queue));

    expect(queue.sent).toEqual([]);
    for (const delaySeconds of [-1, 1.5, Number.NaN]) {
      await expect(
        db.transaction((tx) =>
          enqueueInTx(tx, 'notification.dispatch', { eventId: ID }, { delaySeconds }),
        ),
      ).rejects.toThrow(/delaySeconds/);
    }
  });

  describe('with a dedupeKey', () => {
    const add = (tx: Tx) =>
      enqueueInTx(tx, 'notification.dispatch', { eventId: ID }, { dedupeKey: 'once' });

    it('queues once, also when two transactions race', async () => {
      const ids = await Promise.all(Array.from({ length: 8 }, () => db.transaction(add)));

      expect(ids.filter((id) => id !== null)).toEqual([(await onlyRow()).id]);
    });

    it('does not use up the key when the transaction rolls back', async () => {
      await expect(
        db.transaction(async (tx) => {
          await add(tx);
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');

      expect(await db.transaction(add)).not.toBeNull();
    });
  });
});

describe('relay', () => {
  it('sends a committed job with its outbox id as the job id, and marks it sent', async () => {
    const queue = new RecordingQueue();
    const id = await enqueue();

    expect(await relayOnce(relayDeps(queue))).toEqual({ claimed: 1, sent: 1 });
    expect(await relayOnce(relayDeps(queue))).toEqual({ claimed: 0, sent: 0 });

    expect(queue.sent).toEqual([
      { name: 'notification.dispatch', payload: { eventId: ID }, jobId: id },
    ]);
    expect((await onlyRow()).sentAt).not.toBeNull();
  });

  it('cannot see a job whose transaction has not committed', async () => {
    const queue = new RecordingQueue();

    await db.transaction(async (tx) => {
      await enqueueInTx(tx, 'notification.dispatch', { eventId: ID });
      expect(await relayOnce(relayDeps(queue))).toEqual({ claimed: 0, sent: 0 });
    });

    expect(await relayOnce(relayDeps(queue))).toEqual({ claimed: 1, sent: 1 });
  });

  it('never holds a transaction or a row lock while it talks to the queue', async () => {
    const queue = new RecordingQueue();
    await enqueue();
    queue.onSend = async () => {
      const open = await db.execute(sql`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND state LIKE 'idle in transaction%'
      `);
      expect([...open]).toEqual([]);
      // Would throw if the row were still locked.
      await db.execute(sql`SELECT id FROM outbox_messages FOR UPDATE NOWAIT`);
    };

    expect(await relayOnce(relayDeps(queue))).toEqual({ claimed: 1, sent: 1 });
  });

  it('sends each job once when several relays run together', async () => {
    const queue = new RecordingQueue();
    const ids = await Promise.all(Array.from({ length: 60 }, () => enqueue()));

    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while ((await relayOnce({ ...relayDeps(queue), batchSize: 5 })).claimed > 0);
      }),
    );

    expect(queue.sent.map((job) => job.jobId).sort()).toEqual([...ids].sort());
  });

  it('claims no more than it was asked to', async () => {
    await Promise.all(Array.from({ length: 12 }, () => enqueue()));

    expect(await claimDue(db, { limit: 5, leaseMs: LEASE_MS })).toHaveLength(5);
  });

  describe('when it crashes', () => {
    it('after claiming: the job waits for the lease, then another relay sends it', async () => {
      const queue = new RecordingQueue();
      await enqueue();
      await claimDue(db, { limit: 10, leaseMs: LEASE_MS }); // and the process dies here

      expect((await relayOnce(relayDeps(queue))).claimed).toBe(0);
      await makeEverythingDue();
      expect(await relayOnce(relayDeps(queue))).toEqual({ claimed: 1, sent: 1 });
    });

    it('after sending: the job is sent again under the same id, and applied once', async () => {
      const queue = new RecordingQueue();
      const id = await enqueue();
      const [claimed] = await claimDue(db, { limit: 10, leaseMs: LEASE_MS });
      await queue.enqueue('notification.dispatch', { eventId: ID }, { jobId: claimed!.id });
      // The process dies here, before markSent.

      await makeEverythingDue();
      await relayOnce(relayDeps(queue));

      expect(queue.sent.map((job) => job.jobId)).toEqual([id, id]);
      let applied = 0;
      for (const job of queue.sent) {
        await applyOnce(db, { jobId: job.jobId ?? '', effect: 'test.effect' }, () => {
          applied += 1;
          return Promise.resolve();
        });
      }
      expect(applied).toBe(1);
    });

    it('a relay that lost its lease cannot settle the job for the new holder', async () => {
      await enqueue();
      const [stale] = await claimDue(db, { limit: 1, leaseMs: LEASE_MS });
      await makeEverythingDue();
      const [current] = await claimDue(db, { limit: 1, leaseMs: LEASE_MS });

      expect(await markSent(db, stale!)).toBe(false);
      expect(await markFailed(db, stale!, 'Error', 0)).toBe(false);
      expect((await onlyRow()).sentAt).toBeNull();
      expect(await markSent(db, current!)).toBe(true);
    });
  });

  it('keeps a failed job, backs off, and sends it once the queue is back', async () => {
    const queue = new RecordingQueue();
    queue.onSend = () =>
      Promise.reject(Object.assign(new Error('secret-token-in-message'), { code: 'ECONNREFUSED' }));
    await enqueue();

    const waits: number[] = [];
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      await makeEverythingDue();
      expect(await relayOnce(relayDeps(queue))).toEqual({ claimed: 1, sent: 0 });
      const row = await onlyRow();
      expect(row).toMatchObject({ attempts: attempt, sentAt: null });
      expect(row.lastError).toBe('Error ECONNREFUSED');
      waits.push(row.nextAttemptAt.getTime() - Date.now());
    }
    expect(waits[0]).toBeLessThan(3_000);
    expect(waits[5]).toBeGreaterThan(waits[0]!);
    expect(Math.max(...waits)).toBeLessThanOrEqual(5 * 60_000);

    queue.onSend = () => Promise.resolve();
    await makeEverythingDue();
    expect(await relayOnce(relayDeps(queue))).toEqual({ claimed: 1, sent: 1 });
    expect((await onlyRow()).lastError).toBeNull();
  });

  it('one failing job does not stop the others', async () => {
    const queue = new RecordingQueue();
    let first = true;
    queue.onSend = () => {
      if (!first) return Promise.resolve();
      first = false;
      return Promise.reject(new Error('boom'));
    };
    await Promise.all([enqueue(), enqueue(), enqueue()]);

    expect(await relayOnce(relayDeps(queue))).toEqual({ claimed: 3, sent: 2 });
  });

  it('gives up on a send that hangs, and keeps the job', async () => {
    const queue = new RecordingQueue();
    queue.onSend = () => new Promise(() => undefined);
    await enqueue();

    expect(await relayOnce({ ...relayDeps(queue), sendTimeoutMs: 20 })).toEqual({
      claimed: 1,
      sent: 0,
    });
    expect((await onlyRow()).lastError).toBe('TimeoutError');
  });

  it('runs until aborted, and finishes the batch it is sending', async () => {
    const queue = new RecordingQueue();
    const controller = new AbortController();
    queue.onSend = async () => {
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    const running = runRelay(relayDeps(queue), controller.signal);
    await enqueue();

    await running;

    expect((await onlyRow()).sentAt).not.toBeNull();
  });
});

describe('applyOnce', () => {
  const job = { jobId: 'job-1', effect: 'test.effect' };
  const addKey = (key: string) => async (tx: Tx) => {
    await tx
      .insert(jobDedupeKeys)
      .values({ keyHash: key.repeat(64).slice(0, 64), expiresAt: new Date() });
  };

  it('applies a change once when the job is delivered twice', async () => {
    expect(await applyOnce(db, job, addKey('a'))).toBe(true);
    expect(await applyOnce(db, job, addKey('b'))).toBe(false);

    expect(await db.select().from(jobDedupeKeys)).toHaveLength(1);
  });

  it('applies it once when the deliveries run at the same time', async () => {
    const results = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((key) => applyOnce(db, job, addKey(key))),
    );

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await db.select().from(jobDedupeKeys)).toHaveLength(1);
  });

  it('rolls the record back with the change, so the next delivery applies it', async () => {
    await expect(
      applyOnce(db, job, async (tx) => {
        await addKey('a')(tx);
        throw new Error('crashed before commit');
      }),
    ).rejects.toThrow('crashed before commit');
    expect(await db.select().from(processedJobs)).toEqual([]);
    expect(await db.select().from(jobDedupeKeys)).toEqual([]);

    expect(await applyOnce(db, job, addKey('b'))).toBe(true);
  });

  it('a waiting duplicate applies the change when the first delivery fails', async () => {
    let failFirst = (): void => undefined;
    const held = new Promise<void>((resolve) => (failFirst = resolve));
    let started = (): void => undefined;
    const firstStarted = new Promise<void>((resolve) => (started = resolve));

    const first = applyOnce(db, job, async () => {
      started();
      await held;
      throw new Error('first failed');
    });
    const firstResult = expect(first).rejects.toThrow('first failed');
    await firstStarted;
    const second = applyOnce(db, job, addKey('b'));
    failFirst();

    await firstResult;
    expect(await second).toBe(true);
  });

  it('tells the effects of one job apart', async () => {
    expect(await applyOnce(db, { ...job, effect: 'one.effect' }, addKey('a'))).toBe(true);
    expect(await applyOnce(db, { ...job, effect: 'two.effect' }, addKey('b'))).toBe(true);
  });
});

describe('PgDedupeStore', () => {
  it('is shared between processes, and only one of many claims wins', async () => {
    const stores = Array.from({ length: 6 }, () => new PgDedupeStore(db));

    const claims = await Promise.all(stores.map((store) => store.claim('key', 60)));

    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('lets a key be claimed again after it expires or is released', async () => {
    const store = new PgDedupeStore(db);
    expect(await store.claim('key', 60)).toBe(true);
    await db.update(jobDedupeKeys).set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await store.claim('key', 60)).toBe(true);
    expect(await store.claim('key', 60)).toBe(false);

    await store.release('key');
    expect(await store.claim('key', 60)).toBe(true);
  });

  it('does not store the key itself', async () => {
    await new PgDedupeStore(db).claim('welcome:ines@example.com', 60);

    expect(JSON.stringify(await db.select().from(jobDedupeKeys))).not.toContain('ines');
  });
});
