import {
  cvParses,
  events,
  expertProfiles,
  files,
  newId,
  outboxMessages,
  profileFields,
  talentProfiles,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Context } from '../../context.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { appRouter } from '../../router.js';
import { UNKNOWN_SOURCE } from '../../talent/shared.js';
import type { FactSource, SourcedTag } from '../../talent/types.js';
import { createTestApp } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { events as profileEvents } from './events.js';
import { saveTerms } from './save-terms.js';

/*
 * Set 1: only skills and domains the expert adds are shared. Anything from a CV,
 * or of unknown origin, must change nothing anyone else can see.
 */

const database = useTestDatabase();
const EVENT = 'profile.shared_facts_changed';
const at = '2026-12-01T00:00:00Z';
const entered: FactSource = { ...UNKNOWN_SOURCE, origin: 'expert' };
const stale = { code: 'CONFLICT', cause: { reason: 'stale_state' } };

type Field = 'skills' | 'domains';

function caller(user: NonNullable<Context['user']>) {
  const { deps } = createTestApp(database.db);
  return appRouter.createCaller({
    ...deps,
    user,
    site: user.role,
    wrongSite: false,
    requestId: newId(),
    http: { ip: '127.0.0.1', userAgent: null, token: null, setToken() {} },
  });
}

/** An expert with a CV that's been read. No terms are saved yet. */
async function setUp() {
  const { db } = database;
  const expert = await insertUser(db, 'expert');
  const ops = await insertUser(db, 'ops');
  const [fileId, parseId] = [newId(), newId()];
  const now = new Date(at);
  await db.insert(files).values({
    id: fileId,
    ownerUserId: expert.id,
    kind: 'cv',
    storageKey: `test/${fileId}`,
    contentType: 'text/plain',
    sizeBytes: 10,
    uploadedAt: now,
    checkedAt: now,
  });
  await db.insert(cvParses).values({
    id: parseId,
    expertId: expert.id,
    fileId,
    uploadOrder: 1,
    attemptsAllowed: 5,
    acceptedAt: now,
    status: 'ready',
    finishedAt: now,
    text: 'Skills\nSQL, Excel',
    coverage: {},
    truncated: false,
    parserVersion: 'test',
    result: {},
  });
  await db
    .update(expertProfiles)
    .set({ cvFileId: fileId })
    .where(eq(expertProfiles.userId, expert.id));
  await db.insert(talentProfiles).values({ expertId: expert.id, revision: 1 });

  const cvTerm = (value: string, quote: string, patch: Partial<FactSource> = {}): SourcedTag => ({
    value,
    source: {
      origin: 'cv',
      parseId,
      checkedAt: null,
      confidence: 0.95,
      strength: 'claimed',
      evidence: [{ start: 7, end: 7 + quote.length, quote, context: 'skills' }],
      ...patch,
    },
  });
  const mine = caller(expert).profiles;
  const revision = async () => (await mine.getMine()).profile.revision;
  return {
    expert,
    ops,
    mine,
    cvTerm,
    /** Saves these terms. The core profile is only written if `column` is given. */
    async save(value: SourcedTag[], column?: string[]) {
      await db
        .insert(profileFields)
        .values({ expertId: expert.id, field: 'skills', value, protected: true })
        .onConflictDoUpdate({
          target: [profileFields.expertId, profileFields.field],
          set: { value },
        });
      if (column !== undefined) {
        await db
          .update(expertProfiles)
          .set({ skills: column })
          .where(eq(expertProfiles.userId, expert.id));
      }
    },
    add: async (tag: string, shown: 'none' | 'removed' | 'unknown' = 'none') =>
      mine.addTerm({ field: 'skills', tag, shown, expectedRevision: await revision() }),
    remove: async (tag: string) =>
      mine.removeTerm({ field: 'skills', tag, expectedRevision: await revision() }),
  };
}
type Setup = Awaited<ReturnType<typeof setUp>>;

/** Everything that hidden terms must leave exactly the same, including times. */
async function outsideView({ expert, ops }: Setup) {
  const { db } = database;
  return {
    core: await db.select().from(expertProfiles).where(eq(expertProfiles.userId, expert.id)),
    events: await db.select().from(events).where(eq(events.expertId, expert.id)),
    jobs: await db.select().from(outboxMessages).orderBy(outboxMessages.id),
    ops: await caller(ops).profiles.getForOps({ expertId: expert.id }),
  };
}

async function sharedEvents(expertId: string, field: Field = 'skills') {
  const rows = await database.db.select().from(events).where(eq(events.expertId, expertId));
  for (const row of rows) {
    expect(row).toMatchObject({
      type: EVENT,
      actorUserId: expertId,
      actorRole: 'expert',
      subjectType: 'expert_profile',
      subjectId: expertId,
    });
    // Nothing about the term, where it came from, or whether it was added or removed.
    expect(row.payload).toEqual({ field });
  }
  return rows;
}

describe('hidden terms', () => {
  it('change nothing anyone else can see, with or without terms the expert added', async () => {
    for (const visible of [[], [{ value: 'python', source: entered }]]) {
      const setup = await setUp();
      const { save, cvTerm } = setup;
      await save(
        visible,
        visible.map(({ value }) => value),
      );
      const none = await outsideView(setup);
      expect(none.ops.profile).not.toHaveProperty('revision');
      for (const patch of [
        {},
        { strength: 'attributed' },
        { removedAt: at },
      ] satisfies Partial<FactSource>[]) {
        await save([cvTerm('sql', 'SQL', patch), ...visible, cvTerm('excel', 'Excel', patch)]);
        const view = await outsideView(setup);
        expect(view).toEqual(none);
        expect(JSON.stringify(view)).not.toMatch(/"sql"|"excel"|quote":"/i);
      }
    }
  });

  it('shares no skills when a confirmed CV term makes the saved terms disagree with the core column', async () => {
    for (const visible of [[], [{ value: 'python', source: entered }]]) {
      const setup = await setUp();
      const column = visible.map(({ value }) => value);
      await setup.save(visible, column);
      expect((await outsideView(setup)).ops.profile.values.skills).toHaveLength(visible.length);
      await setup.save(
        [
          setup.cvTerm('sql', 'SQL', { checkedAt: at }),
          ...visible,
          setup.cvTerm('excel', 'Excel', { checkedAt: at }),
        ],
        column,
      );
      const view = await outsideView(setup);
      expect(view.ops.profile.values.skills).toEqual([]);
      expect(JSON.stringify(view)).not.toMatch(/"sql"|"excel"|quote":"/i);
    }
  });

  it('never share a CV term marked as confirmed, even if the column has it', async () => {
    const setup = await setUp();
    await setup.save([setup.cvTerm('sql', 'SQL', { checkedAt: at })], ['sql']);
    expect((await outsideView(setup)).ops.profile.values.skills).toEqual([]);
  });

  it('never show ops a term of unknown origin, and never change the saved one', async () => {
    const setup = await setUp();
    const legacy = { value: 'valuation', source: UNKNOWN_SOURCE };
    await setup.save([legacy], ['valuation']);
    expect((await setup.mine.getMine()).profile.values.skills).toEqual([legacy]);
    expect((await outsideView(setup)).ops.profile.values.skills).toEqual([]);
    await setup.add('python');
    const after = await outsideView(setup);
    expect(after.ops.profile.values.skills.map(({ value }) => value)).toEqual(['python']);
    expect(after.core[0]?.skills).toEqual(['valuation', 'python']);
    expect((await setup.mine.getMine()).profile.values.skills).toContainEqual(legacy);
  });

  it('keep seeded terms when the expert adds their first one', async () => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    await db
      .update(expertProfiles)
      .set({ skills: ['valuation'] })
      .where(eq(expertProfiles.userId, expert.id));
    await caller(expert).profiles.addTerm({
      field: 'skills',
      tag: 'python',
      shown: 'none',
      expectedRevision: 0,
    });
    const ops = await insertUser(db, 'ops');
    const shown = await caller(ops).profiles.getForOps({ expertId: expert.id });
    expect(shown.profile.values.skills.map(({ value }) => value)).toEqual(['python']);
    const [core] = await db
      .select({ skills: expertProfiles.skills })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expert.id));
    expect(core?.skills).toEqual(['valuation', 'python']);
    expect(await sharedEvents(expert.id)).toHaveLength(1);
  });
});

describe('changes to what is shared', () => {
  it('save one event and one job each, and repeats save none', async () => {
    const setup = await setUp();
    const { expert, add, remove } = setup;
    const steps: [name: string, run: () => Promise<unknown>, shared: string[], count: number][] = [
      ['add', () => add('python'), ['python'], 1],
      ['add it again', () => add('python'), ['python'], 1],
      ['add another', () => add('sql'), ['python', 'sql'], 2],
      ['remove', () => remove('python'), ['sql'], 3],
      ['remove it again', () => remove('python'), ['sql'], 3],
      ['add a removed term', () => add('python', 'removed'), ['python', 'sql'], 4],
    ];
    const jobsBefore = (await outsideView(setup)).jobs.length;
    for (const [name, run, shared, count] of steps) {
      const before = await outsideView(setup);
      await run();
      const after = await outsideView(setup);
      const seen = after.ops.profile.values.skills.map(({ value }) => value);
      expect(seen.sort(), name).toEqual([...shared].sort());
      expect([...(after.core[0]?.skills ?? [])].sort(), name).toEqual([...shared].sort());
      expect(await sharedEvents(expert.id), name).toHaveLength(count);
      expect(after.jobs.length - jobsBefore, name).toBe(count);
      if (name.endsWith('again')) expect(after, name).toEqual(before);
    }
    const eventIds = (await sharedEvents(expert.id)).map(({ id }) => id);
    const queued = (await outsideView(setup)).jobs.slice(jobsBefore);
    expect(queued.every(({ jobName }) => jobName === 'notification.dispatch')).toBe(true);
    expect(queued.map(({ payload }) => payload)).toEqual(
      expect.arrayContaining(eventIds.map((eventId) => ({ eventId }))),
    );
  });

  it('writes the profile row once when an unknown term is added, although its value stays', async () => {
    const setup = await setUp();
    await setup.save([{ value: 'python', source: UNKNOWN_SOURCE }], ['python']);
    const before = await outsideView(setup);
    await setup.add('python', 'unknown');
    const after = await outsideView(setup);
    expect(after.core[0]?.skills).toEqual(before.core[0]?.skills);
    expect(after.core[0]?.updatedAt).not.toEqual(before.core[0]?.updatedAt);
    expect(after.ops.profile.values.skills.map(({ value }) => value)).toEqual(['python']);
    expect(await sharedEvents(setup.expert.id)).toHaveLength(1);
  });

  it.each([[['python', 'java']], [['java']], [[]]])(
    'refuses every change if the saved terms and profile don’t match, and fixes nothing: %j',
    async (column) => {
      const { db } = database;
      const setup = await setUp();
      await setup.save([{ value: 'python', source: entered }], column);
      const before = await outsideView(setup);
      const saved = await db.select().from(profileFields).orderBy(profileFields.expertId);
      expect(before.ops.profile.values.skills).toEqual([]);
      const base = { field: 'skills' as const, expectedRevision: 1 };
      for (const change of [
        () => setup.mine.addTerm({ ...base, tag: 'tableau', shown: 'none' }),
        () => setup.mine.removeTerm({ ...base, tag: 'python' }),
      ]) {
        await expect(change()).rejects.toMatchObject(stale);
      }
      expect(await outsideView(setup)).toEqual(before);
      expect(await db.select().from(profileFields).orderBy(profileFields.expertId)).toEqual(saved);
    },
  );
});

describe('saving terms directly', () => {
  const sql: SourcedTag = { value: 'sql', source: entered };
  const java: SourcedTag = { value: 'java', source: UNKNOWN_SOURCE };
  const saveDirectly = (
    { expert }: Setup,
    saved: SourcedTag[],
    column: string[],
    tag: string,
    next: SourcedTag[],
  ) =>
    database.db.transaction((tx) =>
      saveTerms(tx, {
        expertId: expert.id,
        field: 'skills',
        tag,
        next,
        before: { saved, column, revision: 1 },
      }),
    );

  it('never writes the core profile for a private change, even with the same value', async () => {
    const setup = await setUp();
    await setup.save([sql], ['sql']);
    const before = await outsideView(setup);
    const next = [sql, setup.cvTerm('excel', 'Excel')];
    expect(await saveDirectly(setup, [sql], ['sql'], 'excel', next)).toBe(2);
    expect(await outsideView(setup)).toEqual(before);
  });

  it('can change the core profile without an event if what’s shared stays the same', async () => {
    const setup = await setUp();
    await setup.save([sql, java], ['sql', 'java']);
    const before = await outsideView(setup);
    expect(await saveDirectly(setup, [sql, java], ['sql', 'java'], 'java', [sql])).toBe(2);
    const after = await outsideView(setup);
    expect(after.core).toMatchObject([{ skills: ['sql'] }]);
    expect({ ...after, core: null }).toEqual({ ...before, core: null });
  });

  it.each<[string, string, SourcedTag[]]>([
    ['a different term', 'python', [{ value: 'excel', source: entered }]],
    ['two terms', 'excel', ['excel', 'python'].map((value) => ({ value, source: entered }))],
  ])('undoes everything if it changes %s', async (_why, tag, added) => {
    const setup = await setUp();
    await setup.save([sql], ['sql']);
    const before = { view: await outsideView(setup), mine: await setup.mine.getMine() };
    await expect(saveDirectly(setup, [sql], ['sql'], tag, [sql, ...added])).rejects.toThrow(
      'A change to one term changed what is shared for another',
    );
    expect({ view: await outsideView(setup), mine: await setup.mine.getMine() }).toEqual(before);
  });
});

describe('terms from a CV, and people who’ve been erased', () => {
  it('never shows the expert a CV term yet, or replaces it, whatever they were shown', async () => {
    const setup = await setUp();
    const cv = setup.cvTerm('sql', 'SQL');
    const removed = setup.cvTerm('excel', 'Excel', { removedAt: at });
    await setup.save([cv, removed]);
    const before = await outsideView(setup);
    const mine = await setup.mine.getMine();
    expect(mine).toMatchObject({
      profile: { values: { skills: [] } },
      removed: { skills: [] },
    });
    for (const tag of ['sql', 'excel']) {
      for (const shown of ['none', 'unknown', 'removed'] as const) {
        await expect(setup.add(tag, shown)).rejects.toMatchObject(stale);
      }
    }
    expect(await outsideView(setup)).toEqual(before);
    const [row] = await database.db
      .select({ value: profileFields.value })
      .from(profileFields)
      .where(eq(profileFields.expertId, setup.expert.id));
    expect(row?.value).toEqual([cv, removed]);
  });

  it('shows ops nothing about someone who’s been erased, even if their rows still match', async () => {
    const setup = await setUp();
    await setup.save([{ value: 'sql', source: entered }], ['sql']);
    expect((await outsideView(setup)).ops.profile.values.skills).toHaveLength(1);
    await database.db
      .update(users)
      .set({ anonymizedAt: new Date() })
      .where(eq(users.id, setup.expert.id));
    expect((await outsideView(setup)).ops).toMatchObject({
      expert: { erased: true },
      profile: { values: { skills: [], domains: [] } },
    });
    await expect(setup.mine.getMine()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('the shared facts event', () => {
  const writeField = (tx: Tx | Db, expertId: string, field: Field = 'skills') =>
    tx
      .insert(profileFields)
      .values({ expertId, field, value: [], protected: true })
      .onConflictDoUpdate({
        target: [profileFields.expertId, profileFields.field],
        set: { value: [] },
      });
  // It writes the same value, which still counts as a write.
  const writeCore = (tx: Tx | Db, expertId: string) =>
    tx.update(expertProfiles).set({ skills: [] }).where(eq(expertProfiles.userId, expertId));
  const record = (tx: Tx, expertId: string, field: Field = 'skills', subjectId = expertId) =>
    recordModuleEvent(tx, profileEvents, {
      actor: { id: expertId, role: 'expert' },
      type: EVENT,
      subjectType: 'expert_profile',
      subjectId,
      expertId,
      payload: { field },
    });

  it.each<[Field, boolean]>([
    ['skills', false],
    ['skills', true],
    ['domains', false],
  ])(
    'is allowed when this transaction wrote both rows (%s, row already there: %s)',
    async (field, exists) => {
      const { db } = database;
      const { expert } = await setUp();
      if (exists) await writeField(db, expert.id, field);
      await db.transaction(async (tx) => {
        await writeField(tx, expert.id, field);
        await writeCore(tx, expert.id);
        await record(tx, expert.id, field);
      });
      expect(await sharedEvents(expert.id, field)).toHaveLength(1);
    },
  );

  it.each<[string, (tx: Tx, expertId: string, otherId: string) => Promise<unknown>]>([
    ['neither row was written', (tx, id) => record(tx, id)],
    [
      'only the field was written',
      async (tx, id) => {
        await writeField(tx, id);
        await record(tx, id);
      },
    ],
    [
      'only the profile was written',
      async (tx, id) => {
        await writeCore(tx, id);
        await record(tx, id);
      },
    ],
    [
      'the other field was written',
      async (tx, id) => {
        await writeField(tx, id, 'domains');
        await writeCore(tx, id);
        await record(tx, id);
      },
    ],
    [
      'another expert’s rows were written',
      async (tx, id, otherId) => {
        await writeField(tx, otherId);
        await writeCore(tx, otherId);
        await record(tx, id);
      },
    ],
    [
      'the subject is someone else',
      async (tx, id, otherId) => {
        await writeField(tx, id);
        await writeCore(tx, id);
        await record(tx, id, 'skills', otherId);
      },
    ],
    [
      'the rows were written in a savepoint',
      async (tx, id) => {
        await tx.transaction(async (inner) => {
          await writeField(inner, id);
          await writeCore(inner, id);
        });
        await record(tx, id);
      },
    ],
    [
      'the rows and event were all in a savepoint',
      (tx, id) =>
        tx.transaction(async (inner) => {
          await writeField(inner, id);
          await writeCore(inner, id);
          await record(inner, id);
        }),
    ],
    [
      'one row was written in a savepoint',
      async (tx, id) => {
        await writeField(tx, id);
        await tx.transaction((inner) => writeCore(inner, id));
        await record(tx, id);
      },
    ],
  ])('is refused if %s, and the whole transaction rolls back', async (_why, run) => {
    const { db } = database;
    const [one, two] = [await setUp(), await setUp()];
    // Both rows were already written by an earlier, committed transaction.
    for (const { expert } of [one, two]) {
      await db.transaction(async (tx) => {
        await writeField(tx, expert.id);
        await writeField(tx, expert.id, 'domains');
        await writeCore(tx, expert.id);
      });
    }
    const everything = async () => ({
      core: await db.select().from(expertProfiles).orderBy(expertProfiles.userId),
      fields: await db
        .select()
        .from(profileFields)
        .orderBy(profileFields.expertId, profileFields.field),
      events: await db.select().from(events).orderBy(events.id),
      jobs: await db.select().from(outboxMessages).orderBy(outboxMessages.id),
    });
    const before = await everything();
    await expect(db.transaction((tx) => run(tx, one.expert.id, two.expert.id))).rejects.toThrow(
      'invalid event subject or attribution',
    );
    expect(await everything()).toEqual(before);
  });

  /*
   * `recordEvent` has checks of its own that can hide these. So call this
   * event's check directly, with both rows written and only one thing wrong.
   */
  type Event = Parameters<NonNullable<(typeof profileEvents)[typeof EVENT]['check']>>[1];
  it.each<
    [
      string,
      boolean,
      (event: Event, otherId: string) => Partial<Event>,
      ((tx: Tx, id: string) => Promise<unknown>)?,
    ]
  >([
    ['nothing is wrong', true, () => ({})],
    [
      'the actor is ops',
      false,
      ({ subjectId }) => ({ actor: { id: subjectId, role: 'ops' as const } }),
    ],
    ['there’s no actor', false, () => ({ actor: null })],
    [
      'the actor is another expert',
      false,
      (_event, id) => ({ actor: { id, role: 'expert' as const } }),
    ],
    ['it’s on another expert’s history', false, (_event, id) => ({ expertId: id })],
    [
      'the account isn’t active',
      false,
      () => ({}),
      (tx, id) => tx.update(users).set({ status: 'deactivated' }).where(eq(users.id, id)),
    ],
    [
      'the expert has been erased',
      false,
      () => ({}),
      (tx, id) => tx.update(users).set({ anonymizedAt: new Date() }).where(eq(users.id, id)),
    ],
  ])('when %s, its own check returns %s', async (_why, allowed, patch, change) => {
    const [{ expert }, other] = [await setUp(), await setUp()];
    const { check } = profileEvents[EVENT];
    if (check === undefined) throw new Error('The event has no check');
    const result = await database.db.transaction(async (tx) => {
      await writeField(tx, expert.id);
      await writeCore(tx, expert.id);
      await change?.(tx, expert.id);
      const event: Event = {
        type: EVENT,
        subjectType: 'expert_profile',
        subjectId: expert.id,
        expertId: expert.id,
        actor: { id: expert.id, role: 'expert' },
      };
      return check(tx, { ...event, ...patch(event, other.expert.id) }, { field: 'skills' });
    });
    expect(result).toBe(allowed);
  });

  it('is rolled back with both writes if something later fails', async () => {
    const { db } = database;
    const setup = await setUp();
    const before = await outsideView(setup);
    await expect(
      db.transaction(async (tx) => {
        await writeField(tx, setup.expert.id);
        await writeCore(tx, setup.expert.id);
        await record(tx, setup.expert.id);
        throw new Error('something later failed');
      }),
    ).rejects.toThrow('something later failed');
    expect(await outsideView(setup)).toEqual(before);
  });
});
