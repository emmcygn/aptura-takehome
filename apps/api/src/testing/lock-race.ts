import { createDb, eraseExpertPersonalData, type Db, type Tx } from '@aptura/db';
import { sql } from 'drizzle-orm';
import { expect, vi } from 'vitest';

export const userForUpdate = /select .* from "users" .* for update$/i;

export function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function backendPid(db: Db | Tx): Promise<number> {
  const [row] = await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
  if (row === undefined) throw new Error('Missing backend PID');
  return row.pid;
}

/**
 * Pause the first transaction before commit, or immediately after its named
 * statement executes. The latter lets us see its row lock before any later
 * writes, FK checks or trigger locks can mask a missing SELECT lock.
 */
export async function lockRace<A, B>(
  database: { db: Db; url: string },
  options: {
    first: (db: Db) => Promise<A>;
    pauseAfter?: RegExp;
    userId?: string;
    skipMatches?: number;
    inspectFirst?: (tx: Tx) => Promise<void>;
    inspectWhileBlocked?: (tx: Tx) => Promise<void>;
    second: (db: Db, firstPaused: Promise<void>) => Promise<B>;
    startSecondEarly?: boolean;
    waitsOn: RegExp | null;
  },
): Promise<[A, B]> {
  const firstDb = createDb(database.url, { max: 1 });
  const secondDb = createDb(database.url, { max: 1 });
  const paused = latch();
  const release = latch();
  let firstPaused = false;
  let first: Promise<A> | undefined;
  let second: Promise<B> | undefined;
  const stop = new AbortController();
  let firstPid: number | undefined;
  let secondFinished = false;
  let remainingMatches = options.skipMatches ?? 0;
  const pause = async (tx: Tx) => {
    firstPaused = true;
    paused.resolve();
    await release.promise;
    stop.signal.throwIfAborted();
    await options.inspectWhileBlocked?.(tx);
  };

  const transaction = firstDb.transaction.bind(firstDb);
  const gate = vi.spyOn(firstDb, 'transaction').mockImplementation((run, config) =>
    transaction(async (tx) => {
      if (firstPaused) return run(tx);
      firstPid = await backendPid(tx);
      const statement = options.pauseAfter;
      if (statement === undefined) {
        const result = await run(tx);
        await pause(tx);
        return result;
      }
      const session = tx._.session;
      const prepare = session.prepareQuery.bind(session);
      let reachedProfile = false;
      const spy = vi.spyOn(session, 'prepareQuery').mockImplementation((...args) => {
        const query = prepare(...args);
        const { sql, params } = query.getQuery();
        if (statement === userForUpdate && sql.includes(' from "expert_profiles" ')) {
          reachedProfile = true;
        }
        if (
          statement.test(sql) &&
          (options.userId === undefined || params.includes(options.userId))
        ) {
          const execute = query.execute.bind(query);
          vi.spyOn(query, 'execute').mockImplementation(async (...params) => {
            const result = await execute(...params);
            if (remainingMatches > 0) remainingMatches--;
            else if (!firstPaused) {
              // Session writers can re-lock the same user later. The ordered
              // user prelock must come before they reach the profile.
              expect(reachedProfile, 'Reached the expert profile before the user prelock').toBe(
                false,
              );
              await pause(tx);
            }
            return result;
          });
        }
        return query;
      });
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await run(tx);
      } finally {
        spy.mockRestore();
      }
      if (firstPaused) await options.inspectFirst?.(tx);
      return result;
    }, config),
  );

  try {
    await Promise.all(
      [firstDb, secondDb].map(async (db) => {
        await db.execute(sql`set statement_timeout = '10s'`);
      }),
    );
    const secondPid = await backendPid(secondDb);
    const startSecond = () => {
      second = options.second(secondDb, paused.promise).finally(() => {
        secondFinished = true;
      });
      void second.catch(() => {});
      return second;
    };
    first = options.first(firstDb);
    void first.catch(() => {});
    if (options.startSecondEarly) startSecond();
    await vi.waitFor(
      () => {
        expect(
          firstPaused,
          `First transaction did not reach ${options.pauseAfter ?? 'commit'}`,
        ).toBe(true);
      },
      { timeout: 5_000 },
    );
    const competing = second ?? startSecond();
    if (options.waitsOn === null) {
      await vi.waitFor(() => expect(secondFinished).toBe(true), { timeout: 2_000 });
      release.resolve();
      return await Promise.all([first, competing]);
    }
    const waitsOn = options.waitsOn;
    await vi.waitFor(
      async () => {
        expect(
          secondFinished,
          `Second operation finished before waiting on ${options.waitsOn}`,
        ).toBe(false);
        const [row] = await database.db.execute<{ query: string; blockers: number[] }>(sql`
        select query, pg_blocking_pids(pid) as blockers
        from pg_stat_activity where pid = ${secondPid}
      `);
        expect(row?.blockers).toContain(firstPid);
        expect(row?.query).toMatch(waitsOn);
      },
      { timeout: 5_000 },
    );
    expect(secondFinished).toBe(false);
    release.resolve();
    return await Promise.all([first, competing]);
  } finally {
    stop.abort();
    gate.mockRestore();
    paused.resolve();
    release.resolve();
    await Promise.all([
      Promise.allSettled([first, second]),
      firstDb.$client.end({ timeout: 1 }),
      secondDb.$client.end({ timeout: 1 }),
    ]);
  }
}

export async function raceErasure<T>(
  database: { db: Db; url: string },
  when: 'before' | 'after',
  expertId: string,
  writer: (db: Db) => Promise<T>,
  options: {
    writerLock?: RegExp;
    skipMatches?: number;
    inspectWriter?: (tx: Tx) => Promise<void>;
  } = {},
) {
  const erase = (db: Db) =>
    db.transaction((tx) => eraseExpertPersonalData(tx, expertId, { actorUserId: null }), {
      isolationLevel: 'read committed',
    });
  const writerLock = options.writerLock ?? userForUpdate;
  if (when === 'before') {
    const [erasure, result] = await lockRace(database, {
      first: erase,
      second: writer,
      waitsOn: writerLock,
    });
    return { erasure, result };
  }
  const [result, erasure] = await lockRace(database, {
    first: writer,
    pauseAfter: writerLock,
    userId: expertId,
    skipMatches: options.skipMatches,
    inspectFirst: options.inspectWriter,
    second: erase,
    waitsOn: userForUpdate,
  });
  return { erasure, result };
}
