import {
  events,
  expertProfiles,
  outboxMessages,
  profileFields,
  talentProfiles,
  type Db,
} from '@aptura/db';
import { eq, sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { changeTerm, type TermChange } from './picker.js';

/*
 * A database retry runs the whole change again. It must lock and read everything
 * again, so it can't use something another request has since changed.
 */

const database = useTestDatabase();

async function saved(expertId: string) {
  const { db } = database;
  return {
    core: await db.select().from(expertProfiles).where(eq(expertProfiles.userId, expertId)),
    talent: await db.select().from(talentProfiles).where(eq(talentProfiles.expertId, expertId)),
    fields: await db
      .select()
      .from(profileFields)
      .where(eq(profileFields.expertId, expertId))
      .orderBy(profileFields.field),
    events: await db.select().from(events).where(eq(events.expertId, expertId)),
    jobs: await db.select().from(outboxMessages).orderBy(outboxMessages.id),
  };
}

const add = (tag: string, expectedRevision: number): TermChange => ({
  field: 'skills',
  tag,
  decision: 'add',
  shown: 'none',
  expectedRevision,
});

/**
 * Runs the change, but makes Postgres fail its first try after every write is
 * done. `between` then runs before the retry.
 */
async function changeWithRetry(
  expertId: string,
  input: TermChange,
  code: 'serialization_failure' | 'deadlock_detected',
  between: () => Promise<unknown>,
) {
  const { db } = database;
  const transaction = db.transaction.bind(db);
  let didWrite = false;
  const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (work, options) => {
    try {
      return await transaction(async (tx) => {
        await work(tx);
        didWrite = true;
        await tx.execute(sql.raw(`DO $$ BEGIN RAISE ${code}; END $$`));
        throw new Error('The first try did not fail');
      }, options);
    } catch (error) {
      await between();
      throw error;
    }
  });
  try {
    const result = await changeTerm({ db }, expertId, input).catch((error: unknown) => error);
    // A `between` that uses `db` adds its own calls, so it uses `other` instead.
    expect(spy).toHaveBeenCalledTimes(2);
    expect(didWrite).toBe(true);
    return result;
  } finally {
    spy.mockRestore();
  }
}

/** Another request. It must not use the connection that's being watched. */
async function other(work: (db: Db) => Promise<unknown>) {
  const { createDb } = await import('@aptura/db');
  const db = createDb(database.url, { max: 1 });
  try {
    await work(db);
  } finally {
    await db.$client.end();
  }
}

const stale = { code: 'CONFLICT', reason: 'stale_state' };
const codes = ['serialization_failure', 'deadlock_detected'] as const;

it.each(codes)('saves one change, one event and one job after %s', async (code) => {
  const expert = await insertUser(database.db, 'expert');
  const before = await saved(expert.id);
  let between: Awaited<ReturnType<typeof saved>> | undefined;
  const result = await changeWithRetry(expert.id, add('sql', 0), code, async () => {
    between = await saved(expert.id);
  });
  // Everything from the first try was undone.
  expect(between).toEqual(before);
  expect(result).toMatchObject({ revision: 1, state: 'entered' });
  const after = await saved(expert.id);
  expect(after).toMatchObject({
    core: [{ skills: ['sql'] }],
    talent: [{ revision: 1 }],
    fields: [{ value: [{ value: 'sql' }] }],
    events: [{ type: 'profile.shared_facts_changed', payload: { field: 'skills' } }],
  });
  expect(after.jobs).toHaveLength(before.jobs.length + 1);
});

it.each(codes)(
  'changes nothing if the same change was saved before the retry: %s',
  async (code) => {
    const expert = await insertUser(database.db, 'expert');
    let first: Awaited<ReturnType<typeof saved>> | undefined;
    const result = await changeWithRetry(expert.id, add('sql', 0), code, async () => {
      await other((db) => changeTerm({ db }, expert.id, add('sql', 0)));
      first = await saved(expert.id);
    });
    expect(result).toMatchObject({ revision: 1, state: 'entered' });
    expect(first?.events).toHaveLength(1);
    expect(await saved(expert.id)).toEqual(first);
  },
);

it.each<[string, (expertId: string) => Promise<unknown>]>([
  ['another term was added', (id) => other((db) => changeTerm({ db }, id, add('python', 1)))],
  [
    'what’s shared changed',
    (id) =>
      other((db) =>
        changeTerm({ db }, id, {
          field: 'skills',
          tag: 'excel',
          decision: 'remove',
          expectedRevision: 1,
        }),
      ),
  ],
  [
    'the core profile no longer matches',
    (id) =>
      other((db) =>
        db
          .update(expertProfiles)
          .set({ skills: ['java'] })
          .where(eq(expertProfiles.userId, id)),
      ),
  ],
])('refuses the old change if %s before the retry', async (_why, change) => {
  for (const code of codes) {
    const expert = await insertUser(database.db, 'expert');
    await changeTerm({ db: database.db }, expert.id, add('excel', 0));
    let changed: Awaited<ReturnType<typeof saved>> | undefined;
    const result = await changeWithRetry(expert.id, add('sql', 1), code, async () => {
      await change(expert.id);
      changed = await saved(expert.id);
    });
    expect(result).toMatchObject(stale);
    expect(await saved(expert.id)).toEqual(changed);
  }
});
