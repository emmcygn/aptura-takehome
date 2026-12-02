import {
  events,
  expertProfiles,
  newId,
  profileFields,
  rateLimits,
  talentProfiles,
  users,
  type Db,
} from '@aptura/db';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import type { Context } from '../../context.js';
import { createLogger } from '../../core/logger.js';
import { appRouter } from '../../router.js';
import { UNKNOWN_SOURCE } from '../../talent/shared.js';
import { TERMS } from '../../talent/taxonomy/index.js';
import type { SourcedTag } from '../../talent/types.js';
import { createTestApp, insertAccount, TestBrowser } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { lockRace, userForUpdate } from '../../testing/lock-race.js';

/*
 * Set 1: who can add and remove terms, the limits, and what happens when two
 * things happen at once. Each test here has a matching CV one in
 * `claims.db.test.ts`, which stays with Set 2.
 */

const database = useTestDatabase();
const field = 'skills' as const;
const tag = 'sql';
const entered: SourcedTag = { value: tag, source: { ...UNKNOWN_SOURCE, origin: 'expert' } };
const stale = { code: 'CONFLICT', cause: { reason: 'stale_state' } };

function caller(db: Db, user: Context['user'], site: Context['site'] = user?.role ?? 'expert') {
  const { deps } = createTestApp(db);
  return appRouter.createCaller({
    ...deps,
    user,
    site,
    wrongSite: false,
    requestId: newId(),
    http: { ip: '127.0.0.1', userAgent: null, token: null, setToken() {} },
  }).profiles;
}
const add = (
  db: Db,
  user: Context['user'],
  expectedRevision = 0,
  shown: 'none' | 'removed' | 'unknown' = 'none',
) => caller(db, user).addTerm({ field, tag, shown, expectedRevision });
const remove = (db: Db, user: Context['user'], expectedRevision: number) =>
  caller(db, user).removeTerm({ field, tag, expectedRevision });

async function saved(expertId: string) {
  const { db } = database;
  const own = eq(profileFields.expertId, expertId);
  return {
    core: await db.select().from(expertProfiles).where(eq(expertProfiles.userId, expertId)),
    talent: await db.select().from(talentProfiles).where(eq(talentProfiles.expertId, expertId)),
    fields: await db.select().from(profileFields).where(own).orderBy(profileFields.field),
    events: await db.select().from(events).where(eq(events.expertId, expertId)),
  };
}

async function save(expertId: string, value: unknown, column: string[]) {
  const { db } = database;
  await db.insert(talentProfiles).values({ expertId, revision: 1 });
  await db.insert(profileFields).values({ expertId, field, value, protected: true });
  await db
    .update(expertProfiles)
    .set({ skills: column })
    .where(eq(expertProfiles.userId, expertId));
}

it('adds, repeats, removes and adds again, and refuses anything out of date', async () => {
  const { db } = database;
  const expert = await insertUser(db, 'expert');
  const result = (revision: number, state: 'entered' | 'removed') => ({
    revision,
    field,
    tag,
    state,
  });
  await expect(remove(db, expert, 0)).rejects.toMatchObject(stale);
  for (const shown of ['removed', 'unknown'] as const) {
    await expect(add(db, expert, 0, shown)).rejects.toMatchObject(stale);
  }
  await expect(add(db, expert, 1)).rejects.toMatchObject(stale);
  expect(await add(db, expert)).toEqual(result(1, 'entered'));
  const first = await saved(expert.id);
  expect(first.fields).toMatchObject([{ protected: true, sourceParseId: null, value: [entered] }]);
  // A reply that was lost can be sent again, whatever it expected.
  expect(await add(db, expert, 0, 'unknown')).toEqual(result(1, 'entered'));
  expect(await saved(expert.id)).toEqual(first);

  await expect(remove(db, expert, 0)).rejects.toMatchObject(stale);
  expect(await remove(db, expert, 1)).toEqual(result(2, 'removed'));
  const removed = await saved(expert.id);
  expect(removed.core).toMatchObject([{ skills: [] }]);
  expect(removed.fields[0]?.value).toEqual([
    { value: tag, source: { ...entered.source, removedAt: expect.any(String) } },
  ]);
  const mine = await caller(db, expert).getMine();
  expect(mine).toMatchObject({
    profile: { revision: 2, values: { skills: [] } },
    removed: { skills: [{ value: tag }] },
  });
  expect(await remove(db, expert, 0)).toEqual(result(2, 'removed'));
  for (const shown of ['none', 'unknown'] as const) {
    await expect(add(db, expert, 2, shown)).rejects.toMatchObject(stale);
  }
  // An old request to add it can't undo the newer removal.
  await expect(add(db, expert, 0)).rejects.toMatchObject(stale);
  expect(await saved(expert.id)).toEqual(removed);
  expect(await add(db, expert, 2, 'removed')).toEqual(result(3, 'entered'));
  const last = await saved(expert.id);
  expect(last.fields[0]?.value).toEqual([entered]);
  expect(last.events).toHaveLength(3);
});

it('accepts every skill and domain on the list, but only in its own field', async () => {
  const { db } = database;
  const expert = await insertUser(db, 'expert');
  const ops = await insertUser(db, 'ops');
  const terms = TERMS.filter(({ kind }) => kind !== 'credential');
  const inField = (kind: 'skill' | 'domain') => terms.filter((term) => term.kind === kind);
  // Reset the limit, so this can use the real route for every term.
  let revision = 0;
  for (const [i, { kind, label }] of terms.entries()) {
    if (i % 25 === 0) await db.delete(rateLimits);
    const target = kind === 'skill' ? 'skills' : 'domains';
    const reply = await caller(db, expert).addTerm({
      field: target,
      tag: label,
      shown: 'none',
      expectedRevision: revision,
    });
    revision += 1;
    expect(reply).toEqual({ field: target, tag: label, revision, state: 'entered' });
  }
  const { profile } = await caller(db, ops).getForOps({ expertId: expert.id });
  const names = (tags: readonly { value: string }[]) => tags.map(({ value }) => value);
  expect(names(profile.values.skills)).toEqual(inField('skill').map(({ label }) => label));
  expect(names(profile.values.domains)).toEqual(inField('domain').map(({ label }) => label));
  expect(names(profile.values.skills)).toContain('nursing');

  await db.delete(rateLimits);
  const onlySkill = inField('skill').find(({ label }) =>
    inField('domain').every((term) => term.label !== label),
  );
  for (const wrong of [onlySkill?.label ?? '', 'cfa']) {
    await expect(
      caller(db, expert).addTerm({
        field: 'domains',
        tag: wrong,
        shown: 'none',
        expectedRevision: revision,
      }),
    ).rejects.toMatchObject({ cause: { reason: 'unknown_term' } });
  }
});

it('refuses other roles, sites and people, and anyone who isn’t active any more', async () => {
  const { db } = database;
  const expert = await insertUser(db, 'expert');
  const other = await insertUser(db, 'expert');
  const ops = await insertUser(db, 'ops');
  await add(db, expert);
  const before = await saved(expert.id);
  const input = { field, tag, expectedRevision: 1 };
  const attempts = (profiles: ReturnType<typeof caller>) => [
    () => profiles.getMine(),
    () => profiles.addTerm({ ...input, shown: 'none' }),
    () => profiles.removeTerm(input),
  ];
  for (const [user, site, reason] of [
    [ops, 'ops', 'wrong_role'],
    [expert, 'ops', 'wrong_site'],
    [null, 'expert', 'signed_out'],
  ] as const) {
    for (const attempt of attempts(caller(db, user, site))) {
      await expect(attempt()).rejects.toMatchObject({ cause: { reason } });
    }
  }
  const forOps = { expertId: expert.id };
  await expect(caller(db, expert).getForOps(forOps)).rejects.toMatchObject({
    cause: { reason: 'wrong_role' },
  });
  await expect(caller(db, null, 'ops').getForOps(forOps)).rejects.toMatchObject({
    cause: { reason: 'signed_out' },
  });
  await expect(caller(db, ops).getForOps({ expertId: ops.id })).rejects.toMatchObject({
    cause: { reason: 'not_found' },
  });
  // Each person only ever changes their own profile.
  await expect(caller(db, other).removeTerm(input)).rejects.toMatchObject(stale);
  expect(await caller(db, other).getMine()).toMatchObject({ profile: { values: { skills: [] } } });

  for (const status of ['suspended', 'deactivated'] as const) {
    await db.update(users).set({ status }).where(eq(users.id, expert.id));
    for (const attempt of attempts(caller(db, expert)).slice(1)) {
      await expect(attempt()).rejects.toMatchObject({ cause: { reason: 'not_found' } });
    }
  }
  expect(await saved(expert.id)).toEqual(before);
  expect(await saved(other.id)).toMatchObject({ talent: [], fields: [], events: [] });
});

it('keeps unknown and personal text out of HTTP errors, logs and events', async () => {
  const { db } = database;
  const logs: string[] = [];
  const app = createTestApp(db, { log: createLogger('api', { write: (line) => logs.push(line) }) });
  try {
    const expert = await insertAccount(db, 'expert');
    const browser = new TestBrowser(app);
    expect((await browser.signIn('expert', expert.email)).status).toBe(200);
    for (const rejected of [
      'other made-up work',
      'financial modeling',
      'SQL',
      'private\nline',
      'private telephone 0123456789',
    ]) {
      const escaped = JSON.stringify(rejected).slice(1, -1);
      for (const [procedure, extra] of [
        ['addTerm', { shown: 'none' }],
        ['removeTerm', {}],
      ] as const) {
        const result = await browser.mutate('expert', `profiles.${procedure}`, {
          ...extra,
          field,
          tag: rejected,
          expectedRevision: 0,
        });
        expect(result.status).toBe(400);
        expect(result.error).toMatchObject({
          message: 'Choose a skill or field from the list.',
          data: { reason: 'unknown_term' },
        });
        expect(result.raw).not.toContain(rejected);
        expect(result.raw).not.toContain(escaped);
      }
      expect(logs.join('')).not.toContain(escaped);
    }
    const someoneElse = await browser.mutate('expert', 'profiles.addTerm', {
      field,
      tag,
      shown: 'none',
      expectedRevision: 0,
      expertId: newId(),
    });
    expect(someoneElse.error?.data.reason).toBe('invalid_input');
    const after = await saved(expert.id);
    expect(after).toMatchObject({ talent: [], fields: [] });
    // Signing in saves its own events.
    expect(after.events.filter(({ type }) => type.startsWith('profile.'))).toEqual([]);
    expect(JSON.stringify(after.events)).not.toMatch(/made-up work|private|telephone/);

    // None of the CV routes exist yet, so nothing can call them.
    for (const route of ['decideClaim', 'retryMyParse', 'retryParse', 'openCv']) {
      expect((await browser.mutate('expert', `profiles.${route}`, {})).status).toBe(404);
    }
    expect((await browser.query('expert', 'profiles.applicationEvidence', {})).status).toBe(404);
  } finally {
    await app.app.close();
  }
});

it('refuses broken saved terms, and rolls back an addition above the limit', async () => {
  const { db } = database;
  const ops = await insertUser(db, 'ops');
  const legacy = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ value: `legacy ${i}`, source: UNKNOWN_SOURCE }));
  for (const [value, column, reason] of [
    [{ skills: [tag] }, [], 'profile_unavailable'],
    // The database never lets the column repeat a term.
    [[entered, entered], [tag], 'profile_unavailable'],
    [legacy(100), legacy(100).map((term) => term.value), 'too_many_terms'],
  ] as const) {
    const expert = await insertUser(db, 'expert');
    await save(expert.id, value, [...column]);
    const before = await saved(expert.id);
    await expect(add(db, expert, 1)).rejects.toMatchObject({ cause: { reason } });
    if (reason === 'profile_unavailable') {
      await expect(remove(db, expert, 1)).rejects.toMatchObject({ cause: { reason } });
    }
    const { profile } = await caller(db, ops).getForOps({ expertId: expert.id });
    expect(profile.values).toEqual({ skills: [], domains: [] });
    expect(await saved(expert.id)).toEqual(before);
  }
});

it('counts every change and repeat towards one limit for each expert', async () => {
  const { db } = database;
  await db.delete(rateLimits);
  const expert = await insertUser(db, 'expert');
  const other = await insertUser(db, 'expert');
  await add(db, expert);
  for (let i = 0; i < 14; i++) {
    await add(db, expert);
    await expect(remove(db, expert, 99)).rejects.toMatchObject(stale);
  }
  await add(db, expert);
  const before = await saved(expert.id);
  const limited = { code: 'TOO_MANY_REQUESTS', cause: { reason: 'rate_limited' } };
  await expect(remove(db, expert, 1)).rejects.toMatchObject(limited);
  // Changing the case of their ID doesn't get around it.
  await expect(remove(db, { ...expert, id: expert.id.toUpperCase() }, 1)).rejects.toMatchObject(
    limited,
  );
  expect(await saved(expert.id)).toEqual(before);
  expect(await db.select().from(rateLimits)).toHaveLength(1);
  expect(await add(db, other)).toMatchObject({ state: 'entered' });

  await db.update(rateLimits).set({ hits: sql`array[clock_timestamp() - interval '15 minutes']` });
  expect(await remove(db, expert, 1)).toMatchObject({ state: 'removed' });
});

it('saves one change and one event when the same term is added twice at once', async () => {
  const { db } = database;
  const expert = await insertUser(db, 'expert');
  const [first, second] = await lockRace(database, {
    first: (one) => add(one, expert),
    pauseAfter: userForUpdate,
    userId: expert.id,
    second: (two) => add(two, expert),
    waitsOn: userForUpdate,
  });
  expect(first).toEqual({ revision: 1, field, tag, state: 'entered' });
  expect(second).toEqual(first);
  expect(await saved(expert.id)).toMatchObject({
    core: [{ skills: [tag] }],
    talent: [{ revision: 1 }],
    fields: [{ value: [entered] }],
    events: [expect.any(Object)],
  });
  expect(await add(db, expert)).toEqual(first);
});

it.each([0, 1])(
  'hides someone who’s been erased and refuses their changes, whatever is left (revision %s)',
  async (revision) => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    const ops = await insertUser(db, 'ops');
    if (revision === 1) await add(db, expert);
    await db.update(users).set({ anonymizedAt: new Date() }).where(eq(users.id, expert.id));
    const before = await saved(expert.id);
    for (const attempt of [
      () => caller(db, expert).getMine(),
      () => add(db, expert, revision),
      () => remove(db, expert, revision),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        code: 'NOT_FOUND',
        cause: { reason: 'not_found' },
      });
    }
    expect(await caller(db, ops).getForOps({ expertId: expert.id })).toMatchObject({
      expert: { erased: true },
      profile: { values: { skills: [], domains: [] } },
    });
    expect(await saved(expert.id)).toEqual(before);
  },
);
