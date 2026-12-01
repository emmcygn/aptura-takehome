import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db, type Tx } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import {
  credentialReviews,
  cvParses,
  cvWorkGrants,
  files,
  JSON_NULL,
  profileFields,
  profileSuggestions,
  projectMatchRules,
  talentProfiles,
  users,
} from './schema/index.js';
import { openTransaction, settledOrBlocked } from './testing/concurrency.js';
import {
  makeProject,
  makeUser,
  rejectionOf,
  rejectionOrSuccess,
  SQLSTATE,
  sqlStateOf,
} from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

let database: TestDatabase;
let db: Db;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url);
});

afterAll(async () => {
  await db?.$client.end();
  await database?.drop();
});

async function makeCv(ownerUserId: string): Promise<string> {
  const id = newId();
  await db.insert(files).values({
    id,
    ownerUserId,
    kind: 'cv',
    storageKey: `cv/test/${id}.txt`,
    contentType: 'text/plain',
    sizeBytes: 10,
  });
  return id;
}

let order = 0;
const queued = (expertId: string, fileId: string) => ({
  id: newId(),
  expertId,
  fileId,
  uploadOrder: ++order,
  attemptsAllowed: 5,
  acceptedAt: new Date(),
});
const ready = {
  status: 'ready' as const,
  text: 'Built financial models.',
  truncated: false,
  coverage: { pages: null, unreadablePages: [], partial: false },
  result: {},
  parserVersion: 'rules-v1',
  finishedAt: new Date(),
};

async function makeParse(extra: Partial<typeof cvParses.$inferInsert> = {}) {
  const expert = await makeUser(db, 'expert');
  const row = { ...queued(expert.id, await makeCv(expert.id)), ...extra };
  await db.insert(cvParses).values(row);
  return row;
}

describe('cv_parses', () => {
  it('only reads a CV that belongs to the expert', async () => {
    const [expert, other] = [await makeUser(db, 'expert'), await makeUser(db, 'expert')];
    const statement = db.insert(cvParses).values(queued(expert.id, await makeCv(other.id)));
    expect(await sqlStateOf(statement)).toBe(SQLSTATE.foreignKeyViolation);
  });

  it('keeps one row per file and one row per order, and allows orders of zero or less', async () => {
    const row = await makeParse({ uploadOrder: 0 });
    const again = { ...row, id: newId(), uploadOrder: -1 };
    expect(await sqlStateOf(db.insert(cvParses).values(again))).toBe(SQLSTATE.uniqueViolation);
    const sameOrder = { ...row, id: newId(), fileId: await makeCv(row.expertId) };
    expect(await sqlStateOf(db.insert(cvParses).values(sameOrder))).toBe(SQLSTATE.uniqueViolation);
    await db.insert(cvParses).values({ ...sameOrder, uploadOrder: -1 });
  });

  it.each([
    ['more attempts than allowed', { attemptsUsed: 6 }],
    ['more than 11 attempts allowed', { attemptsAllowed: 12 }],
    ['a third manual retry', { manualRetries: 3 }],
    ['processing without a claim', { status: 'processing' as const }],
    ['a claim on a queued row', { leaseToken: newId(), leaseExpiresAt: new Date() }],
    ['half a claim', { status: 'processing' as const, leaseToken: newId(), leaseExpiresAt: null }],
    ['ready without a result', { ...ready, result: null }],
    ['a result on a queued row', { result: {}, text: 'x' }],
    ['failed without a reason', { status: 'failed' as const, finishedAt: new Date() }],
    [
      'failed with CV text',
      {
        status: 'failed' as const,
        failureCode: 'no_text' as const,
        finishedAt: new Date(),
        text: 'x',
      },
    ],
    ['a final state without a finish time', { ...ready, finishedAt: null }],
    ['erased with CV text', { ...ready, status: 'erased' as const }],
  ])('refuses %s', async (_name, extra) => {
    const expert = await makeUser(db, 'expert');
    const values = { ...queued(expert.id, await makeCv(expert.id)), ...extra };
    expect(await sqlStateOf(db.insert(cvParses).values(values))).toBe(SQLSTATE.checkViolation);
  });
});

describe('named rules', () => {
  const failed = { status: 'failed' as const, finishedAt: new Date() };
  it.each([
    ['cv_parses_text_length_check', { ...ready, text: 'x'.repeat(100_001) }],
    ['cv_parses_failure_code_check', { ...failed, failureCode: 'made_up' as 'no_text' }],
    ['cv_parses_result_check', { ...ready, text: null }],
    ['cv_parses_result_check', { ...ready, parserVersion: null }],
    ['cv_parses_result_check', { ...ready, coverage: null }],
    ['cv_parses_result_check', { ...ready, truncated: null }],
    ['cv_parses_result_check', { ...failed, failureCode: 'no_text' as const, result: {} }],
    ['cv_parses_result_check', { ...failed, failureCode: 'no_text' as const, coverage: {} }],
    ['cv_parses_result_object_check', { ...ready, result: [] }],
    ['cv_parses_result_object_check', { ...ready, coverage: [] }],
    ['cv_parses_result_size_check', { ...ready, result: { x: 'x'.repeat(2_000_001) } }],
    ['cv_parses_result_size_check', { ...ready, coverage: { x: 'x'.repeat(100_001) } }],
    ['cv_parses_schedule_check', { ...ready, nextAttemptAt: new Date() }],
  ])('%s refuses a bad parse (case %#)', async (constraint, extra) => {
    const expert = await makeUser(db, 'expert');
    const values = { ...queued(expert.id, await makeCv(expert.id)), ...extra };
    expect(await rejectionOf(db.insert(cvParses).values(values))).toEqual({
      code: SQLSTATE.checkViolation,
      constraint,
    });
  });

  it.each([
    ['credential_reviews_fact_hash_check', { factHash: 'not a hash' }],
    ['credential_reviews_tag_check', { tag: '' }],
    ['credential_reviews_tag_check', { tag: 'CFA' }],
    ['credential_reviews_tag_check', { tag: ' cfa' }],
    ['credential_reviews_tag_check', { tag: 'x'.repeat(81) }],
  ])('%s refuses a bad review (case %#)', async (constraint, extra) => {
    const { expertId } = await makeParse();
    const reviewedBy = (await makeUser(db, 'ops')).id;
    const review = { expertId, tag: 'cfa', factHash: 'a'.repeat(64), reviewedBy };
    const statement = db
      .insert(credentialReviews)
      .values({ ...review, decision: 'accepted', ...extra });
    expect(await rejectionOf(statement)).toEqual({ code: SQLSTATE.checkViolation, constraint });
  });

  it('a suggestion has a decision time once it is decided, and only then', async () => {
    const { id, expertId } = await makeParse(ready);
    const suggestion = { expertId, parseId: id, field: 'skills' as const };
    for (const bad of [
      { status: 'open' as const, decidedAt: new Date() },
      { status: 'kept' as const, decidedAt: null },
    ]) {
      const statement = db.insert(profileSuggestions).values({ ...suggestion, ...bad });
      expect(await rejectionOf(statement)).toEqual({
        code: SQLSTATE.checkViolation,
        constraint: 'profile_suggestions_decided_check',
      });
    }
  });

  it('a field can be cleared to JSON null, but has a size limit', async () => {
    const { expertId } = await makeParse();
    await db.insert(talentProfiles).values({ expertId });
    const row = { expertId, field: 'headline' as const, protected: true };
    const mine = eq(profileFields.expertId, expertId);
    const stored = () =>
      db
        .select({ type: sql<string>`jsonb_typeof(value)` })
        .from(profileFields)
        .where(mine);

    await db.insert(profileFields).values({ ...row, value: JSON_NULL });
    expect(await stored()).toEqual([{ type: 'null' }]);
    await db
      .update(profileFields)
      .set({ value: { text: 'x' } })
      .where(mine);
    expect(await stored()).toEqual([{ type: 'object' }]);
    await db.update(profileFields).set({ value: JSON_NULL }).where(mine);
    expect(await stored()).toEqual([{ type: 'null' }]);

    const tooBig = db
      .update(profileFields)
      .set({ value: 'x'.repeat(2_000_001) })
      .where(mine);
    expect(await rejectionOf(tooBig)).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'profile_fields_value_size_check',
    });
  });
});

describe('a work grant and erasure', () => {
  async function setUp() {
    const { id, expertId } = await makeParse();
    const ops = await makeUser(db, 'ops');
    const grant = (on: Db | Tx) =>
      on.insert(cvWorkGrants).values({ expertId, parseId: id, kind: 'initial' });
    const erase = (tx: Tx) =>
      eraseExpertPersonalData(
        tx,
        expertId,
        { actorUserId: ops.id },
        {
          eraseModuleData: async () => {
            await tx.delete(cvWorkGrants).where(eq(cvWorkGrants.expertId, expertId));
          },
        },
      );
    const left = () => db.$count(cvWorkGrants, eq(cvWorkGrants.expertId, expertId));
    return { grant, erase, left };
  }

  it('erasure waits for a grant written first, then deletes it', async () => {
    const { grant, erase, left } = await setUp();
    const writer = await openTransaction(db);
    const eraser = await openTransaction(db);
    try {
      await grant(writer.tx);
      const erasing = erase(eraser.tx);
      erasing.catch(() => {});
      expect(await settledOrBlocked(erasing, db, eraser.pid, writer.pid)).toBe('blocked');
      await writer.commit();
      await erasing;
      await eraser.commit();
      expect(await left()).toBe(0);
    } finally {
      await writer.rollback();
      await eraser.rollback();
    }
  });

  it('a grant written during erasure waits, and is then refused', async () => {
    const { grant, erase, left } = await setUp();
    const eraser = await openTransaction(db);
    const writer = await openTransaction(db);
    try {
      await erase(eraser.tx);
      const granting = rejectionOrSuccess(grant(writer.tx));
      expect(await settledOrBlocked(granting, db, writer.pid, eraser.pid)).toBe('blocked');
      await eraser.commit();
      expect(await granting).toMatchObject({ code: SQLSTATE.restrictViolation });
      expect(await left()).toBe(0);
    } finally {
      await writer.rollback();
      await eraser.rollback();
    }
  });
});

describe('facts about an expert', () => {
  it('cannot cite another expert’s CV', async () => {
    const mine = await makeParse(ready);
    const theirs = await makeParse(ready);
    await db.insert(talentProfiles).values({ expertId: mine.expertId });
    const cite = { expertId: mine.expertId, parseId: theirs.id };

    for (const statement of [
      db.insert(profileFields).values({
        expertId: mine.expertId,
        field: 'skills',
        value: [],
        protected: false,
        sourceParseId: theirs.id,
      }),
      db.insert(profileSuggestions).values({ ...cite, field: 'skills' }),
      db.insert(cvWorkGrants).values({ ...cite, kind: 'initial' }),
      db.insert(credentialReviews).values({
        ...cite,
        tag: 'cfa charterholder',
        factHash: 'a'.repeat(64),
        decision: 'accepted',
        reviewedBy: (await makeUser(db, 'ops')).id,
      }),
    ]) {
      expect(await sqlStateOf(statement)).toBe(SQLSTATE.foreignKeyViolation);
    }
  });

  it('needs a CV unless the field is protected', async () => {
    const { expertId } = await makeParse();
    await db.insert(talentProfiles).values({ expertId });
    const row = { expertId, field: 'headline' as const, value: {}, protected: false };
    expect(await sqlStateOf(db.insert(profileFields).values(row))).toBe(SQLSTATE.checkViolation);
    await db.insert(profileFields).values({ ...row, protected: true });
  });

  it('has one open suggestion per field', async () => {
    const first = await makeParse(ready);
    const second = { ...queued(first.expertId, await makeCv(first.expertId)), ...ready };
    await db.insert(cvParses).values(second);
    const suggest = (parseId: string) =>
      db.insert(profileSuggestions).values({ expertId: first.expertId, parseId, field: 'skills' });
    await suggest(first.id);
    expect(await sqlStateOf(suggest(second.id))).toBe(SQLSTATE.uniqueViolation);

    // Decided ones don't count, however many there are.
    const decide = { status: 'kept' as const, decidedAt: new Date() };
    const ofExpert = eq(profileSuggestions.expertId, first.expertId);
    await db.update(profileSuggestions).set(decide).where(ofExpert);
    await suggest(second.id);
    await db.update(profileSuggestions).set(decide).where(ofExpert);
    expect(await db.$count(profileSuggestions, ofExpert)).toBe(2);
  });

  it('cannot be written after the expert is erased, except to mark a parse erased', async () => {
    const { id, expertId, fileId } = await makeParse(ready);
    await db.insert(talentProfiles).values({ expertId });
    const ops = await makeUser(db, 'ops');
    // Rows saved before erasure, to check that they can't be changed after it.
    await db
      .insert(profileFields)
      .values({ expertId, field: 'domains', value: [], protected: true });
    await db.insert(profileSuggestions).values({ expertId, parseId: id, field: 'domains' });
    await db.insert(cvWorkGrants).values({ expertId, parseId: id, kind: 'initial' });
    await db.insert(credentialReviews).values({
      expertId,
      tag: 'cfa',
      factHash: 'c'.repeat(64),
      decision: 'accepted',
      reviewedBy: ops.id,
    });
    const other = await makeUser(db, 'expert');
    await db.update(users).set({ anonymizedAt: new Date() }).where(eq(users.id, expertId));
    await db.update(users).set({ anonymizedAt: new Date() }).where(eq(users.id, other.id));

    for (const statement of [
      db.insert(talentProfiles).values({ expertId: other.id }),
      db
        .update(profileFields)
        .set({ value: ['x'] })
        .where(eq(profileFields.expertId, expertId)),
      db
        .update(profileSuggestions)
        .set({ status: 'kept', decidedAt: new Date() })
        .where(eq(profileSuggestions.expertId, expertId)),
      db
        .update(credentialReviews)
        .set({ decision: 'rejected' })
        .where(eq(credentialReviews.expertId, expertId)),
      db.insert(cvWorkGrants).values({ expertId, parseId: id, kind: 'retry' }),
      db.update(cvWorkGrants).set({ kind: 'retry' }).where(eq(cvWorkGrants.expertId, expertId)),
      db.update(cvParses).set({ text: 'late result' }).where(eq(cvParses.id, id)),
      db.insert(cvParses).values({ ...queued(expertId, fileId) }),
      db.update(talentProfiles).set({ revision: 1 }).where(eq(talentProfiles.expertId, expertId)),
      db
        .insert(profileFields)
        .values({ expertId, field: 'skills', value: [], protected: true, sourceParseId: id }),
      db.insert(profileSuggestions).values({ expertId, parseId: id, field: 'skills' }),
      db.insert(credentialReviews).values({
        expertId,
        tag: 'cfa charterholder',
        factHash: 'b'.repeat(64),
        decision: 'accepted',
        reviewedBy: ops.id,
      }),
    ]) {
      expect(await sqlStateOf(statement)).toBe(SQLSTATE.restrictViolation);
    }

    await db
      .update(cvParses)
      .set({
        status: 'erased',
        text: null,
        result: null,
        coverage: null,
        truncated: null,
        parserVersion: null,
      })
      .where(eq(cvParses.id, id));
    const [row] = await db.select().from(cvParses).where(eq(cvParses.id, id));
    expect(row).toMatchObject({ status: 'erased', text: null, result: null });
  });
});

describe('each rule by itself', () => {
  const now = new Date();
  /** A row each status accepts, so each test below only breaks one rule. */
  const valid = {
    queued: { status: 'queued' },
    processing: { status: 'processing', leaseToken: newId(), leaseExpiresAt: now },
    ready,
    superseded: { ...ready, status: 'superseded' },
    failed: { status: 'failed', failureCode: 'no_text', finishedAt: now },
    erased: { status: 'erased', finishedAt: now },
  } as const;
  type Status = keyof typeof valid;
  const statuses = Object.keys(valid) as Status[];
  const contents = {
    text: 'x',
    result: {},
    parserVersion: 'rules-v1',
    truncated: false,
    coverage: {},
  };
  type Content = keyof typeof contents;
  const columns = Object.keys(contents) as Content[];
  const complete: readonly Status[] = ['ready', 'superseded'];

  async function insertParse(extra: Partial<typeof cvParses.$inferInsert>) {
    const expert = await makeUser(db, 'expert');
    const row = { ...queued(expert.id, await makeCv(expert.id)), ...extra };
    await db.insert(cvParses).values(row);
    return row;
  }
  const checkFailed = (constraint: string) => ({ code: SQLSTATE.checkViolation, constraint });

  it.each(statuses)('accepts a valid %s parse', async (status) => {
    await insertParse(valid[status]);
  });

  it.each(
    statuses.flatMap((status) =>
      columns.map((column) => [status, complete.includes(status) ? 'without' : 'with', column]),
    ) as [Status, string, Content][],
  )('refuses a %s parse %s %s', async (status, _how, column) => {
    const value = complete.includes(status) ? null : contents[column];
    expect(await rejectionOf(insertParse({ ...valid[status], [column]: value }))).toEqual(
      checkFailed('cv_parses_result_check'),
    );
  });

  it.each<[string, string, Partial<typeof cvParses.$inferInsert>]>([
    [
      'cv_parses_status_check',
      'an unknown status',
      { ...valid.erased, status: 'made_up' as 'erased' },
    ],
    ['cv_parses_attempts_check', 'fewer than 0 attempts used', { attemptsUsed: -1 }],
    ['cv_parses_attempts_check', 'more used than allowed', { attemptsUsed: 6 }],
    ['cv_parses_attempts_check', '12 attempts allowed', { attemptsAllowed: 12 }],
    ['cv_parses_attempts_check', 'fewer than 0 manual retries', { manualRetries: -1 }],
    ['cv_parses_attempts_check', '3 manual retries', { manualRetries: 3 }],
    [
      'cv_parses_claim_check',
      'a claim on a queued parse',
      { leaseToken: newId(), leaseExpiresAt: now },
    ],
    ['cv_parses_claim_check', 'processing without a claim', { status: 'processing' }],
    [
      'cv_parses_claim_check',
      'a claim with no expiry',
      { ...valid.processing, leaseExpiresAt: null },
    ],
    ['cv_parses_claim_check', 'an expiry with no claim', { leaseExpiresAt: now }],
    [
      'cv_parses_failure_code_check',
      'failed with no reason',
      { status: 'failed', finishedAt: now },
    ],
    ['cv_parses_failure_code_check', 'a reason on a queued parse', { failureCode: 'no_text' }],
    ['cv_parses_finished_check', 'a finish time on a queued parse', { finishedAt: now }],
    [
      'cv_parses_finished_check',
      'a finish time while processing',
      { ...valid.processing, finishedAt: now },
    ],
    ['cv_parses_finished_check', 'ready with no finish time', { ...ready, finishedAt: null }],
    [
      'cv_parses_finished_check',
      'failed with no finish time',
      { ...valid.failed, finishedAt: null },
    ],
    [
      'cv_parses_finished_check',
      'erased with no finish time',
      { ...valid.erased, finishedAt: null },
    ],
    [
      'cv_parses_schedule_check',
      'a next attempt while processing',
      { ...valid.processing, nextAttemptAt: now },
    ],
  ])('%s refuses %s', async (constraint, _why, extra) => {
    expect(await rejectionOf(insertParse(extra))).toEqual(checkFailed(constraint));
  });

  it.each(['expert_id', 'file_id'])('a parse needs %s', async (column) => {
    const expert = await makeUser(db, 'expert');
    const row = queued(expert.id, await makeCv(expert.id));
    const insert = (expertId: string | null, fileId: string | null) =>
      db.execute(sql`INSERT INTO cv_parses
        (id, expert_id, file_id, upload_order, attempts_allowed, accepted_at)
        VALUES (${row.id}, ${expertId}, ${fileId}, ${row.uploadOrder}, 5, now())`);
    const missing = insert(
      column === 'expert_id' ? null : row.expertId,
      column === 'file_id' ? null : row.fileId,
    );
    expect(await rejectionOf(missing)).toEqual({ code: '23502', constraint: null });
    await insert(row.expertId, row.fileId);
  });

  it('accepts the most attempts and manual retries allowed', async () => {
    await insertParse({ attemptsUsed: 11, attemptsAllowed: 11, manualRetries: 2 });
  });

  // JSON in `jsonb::text` is `{"x": "…"}`, which adds 9 characters.
  const object = (bytes: number) => ({ x: 'x'.repeat(bytes - 9) });
  it.each<[string, string, (over: number) => Partial<typeof cvParses.$inferInsert>]>([
    ['text', 'cv_parses_text_length_check', (over) => ({ text: 'x'.repeat(100_000 + over) })],
    ['result', 'cv_parses_result_size_check', (over) => ({ result: object(2_000_000 + over) })],
    ['coverage', 'cv_parses_result_size_check', (over) => ({ coverage: object(100_000 + over) })],
  ])('accepts %s at its exact limit, and refuses one more', async (_name, constraint, extra) => {
    await insertParse({ ...ready, ...extra(0) });
    expect(await rejectionOf(insertParse({ ...ready, ...extra(1) }))).toEqual(
      checkFailed(constraint),
    );
  });

  it('accepts a field value at its exact limit, and refuses one more', async () => {
    const { id: expertId } = await makeUser(db, 'expert');
    await db.insert(talentProfiles).values({ expertId });
    const insert = (field: 'headline' | 'summary', bytes: number) =>
      db.insert(profileFields).values({ expertId, field, value: object(bytes), protected: true });
    await insert('headline', 2_000_000);
    expect(await rejectionOf(insert('summary', 2_000_001))).toEqual(
      checkFailed('profile_fields_value_size_check'),
    );
  });

  it.each([
    ['empty', ''],
    ['63 characters', 'a'.repeat(63)],
    ['65 characters', 'a'.repeat(65)],
    ['capitals', 'A'.repeat(64)],
    ['a letter after f', `${'a'.repeat(63)}g`],
    ['a space at the start', ` ${'a'.repeat(63)}`],
    ['a line break at the end', `${'a'.repeat(64)}\n`],
    ['a good hash on its own line', `x\n${'a'.repeat(64)}`],
  ])('refuses a review with a bad hash: %s', async (_name, factHash) => {
    const { id: expertId } = await makeUser(db, 'expert');
    const reviewedBy = (await makeUser(db, 'ops')).id;
    const review = { expertId, tag: 'x'.repeat(80), decision: 'accepted' as const, reviewedBy };
    expect(await rejectionOf(db.insert(credentialReviews).values({ ...review, factHash }))).toEqual(
      checkFailed('credential_reviews_fact_hash_check'),
    );
    // The longest tag is fine.
    await db
      .insert(credentialReviews)
      .values({ ...review, factHash: '0123456789abcdef'.repeat(4) });
  });

  it.each([
    ['open with a decision time', { status: 'open', decidedAt: now }],
    ...(['kept', 'replaced', 'added', 'superseded'] as const).map(
      (status) => [`${status} with no decision time`, { status, decidedAt: null }] as const,
    ),
  ] as const)('refuses a suggestion that is %s', async (_name, bad) => {
    const { id, expertId } = await insertParse({});
    const suggestion = { expertId, parseId: id, field: 'skills' as const };
    expect(
      await rejectionOf(db.insert(profileSuggestions).values({ ...suggestion, ...bad })),
    ).toEqual(checkFailed('profile_suggestions_decided_check'));
    const decidedAt = bad.status === 'open' ? null : now;
    await db.insert(profileSuggestions).values({ ...suggestion, ...bad, decidedAt });
  });

  it('refuses other bad values, each by its own rule', async () => {
    const { id: parseId, expertId } = await insertParse({});
    const ops = await makeUser(db, 'ops');
    const project = await makeProject(db, ops.id);
    const field = 'made_up' as 'skills';
    for (const [constraint, statement] of [
      [
        'talent_profiles_revision_check',
        () => db.insert(talentProfiles).values({ expertId, revision: -1 }),
      ],
      [
        'cv_work_grants_kind_check',
        () => db.insert(cvWorkGrants).values({ expertId, parseId, kind: 'made_up' as 'initial' }),
      ],
      [
        'profile_suggestions_field_check',
        () => db.insert(profileSuggestions).values({ expertId, parseId, field }),
      ],
      [
        'profile_suggestions_status_check',
        () =>
          db.insert(profileSuggestions).values({
            expertId,
            parseId,
            field: 'skills',
            status: 'made_up' as 'kept',
            decidedAt: now,
          }),
      ],
      [
        'credential_reviews_decision_check',
        () =>
          db.insert(credentialReviews).values({
            expertId,
            tag: 'cfa',
            factHash: 'a'.repeat(64),
            decision: 'made_up' as 'accepted',
            reviewedBy: ops.id,
          }),
      ],
      [
        'project_match_rules_items_check',
        () =>
          db
            .insert(projectMatchRules)
            .values({ projectId: project.id, items: {}, updatedBy: ops.id }),
      ],
      [
        'project_match_rules_revision_check',
        () =>
          db
            .insert(projectMatchRules)
            .values({ projectId: project.id, items: [], revision: 0, updatedBy: ops.id }),
      ],
    ] as const) {
      expect(await rejectionOf(statement()), constraint).toEqual(checkFailed(constraint));
    }
    await db.insert(talentProfiles).values({ expertId });
    const row = { expertId, value: [], protected: true };
    expect(await rejectionOf(db.insert(profileFields).values({ ...row, field }))).toEqual(
      checkFailed('profile_fields_field_check'),
    );
    const unsourced = { ...row, field: 'skills' as const, protected: false };
    expect(await rejectionOf(db.insert(profileFields).values(unsourced))).toEqual(
      checkFailed('profile_fields_source_check'),
    );
  });
});

describe('each guard after erasure', () => {
  interface Saved {
    expertId: string;
    parseId: string;
    /** A CV with no parse yet. */
    fileId: string;
    opsId: string;
  }
  const review = ({ expertId, opsId }: Saved, tag: string) => ({
    expertId,
    tag,
    factHash: 'a'.repeat(64),
    decision: 'accepted' as const,
    reviewedBy: opsId,
  });
  const fill: Record<string, (saved: Saved) => Promise<unknown>> = {
    talent_profiles: ({ expertId }) => db.insert(talentProfiles).values({ expertId }),
    profile_fields: ({ expertId }) =>
      db.insert(profileFields).values({ expertId, field: 'skills', value: [], protected: true }),
    profile_suggestions: ({ expertId, parseId }) =>
      db.insert(profileSuggestions).values({ expertId, parseId, field: 'skills' }),
    credential_reviews: (saved) => db.insert(credentialReviews).values(review(saved, 'cfa')),
    cv_work_grants: ({ expertId, parseId }) =>
      db.insert(cvWorkGrants).values({ expertId, parseId, kind: 'initial' }),
    cv_parses: ({ expertId, fileId }) => db.insert(cvParses).values(queued(expertId, fileId)),
  };
  const change: Record<string, (saved: Saved) => Promise<unknown>> = {
    talent_profiles: ({ expertId }) =>
      db.update(talentProfiles).set({ revision: 1 }).where(eq(talentProfiles.expertId, expertId)),
    profile_fields: ({ expertId }) =>
      db
        .update(profileFields)
        .set({ value: ['x'] })
        .where(eq(profileFields.expertId, expertId)),
    profile_suggestions: ({ expertId }) =>
      db
        .update(profileSuggestions)
        .set({ status: 'kept', decidedAt: new Date() })
        .where(eq(profileSuggestions.expertId, expertId)),
    credential_reviews: ({ expertId }) =>
      db
        .update(credentialReviews)
        .set({ decision: 'rejected' })
        .where(eq(credentialReviews.expertId, expertId)),
    cv_work_grants: ({ expertId }) =>
      db.update(cvWorkGrants).set({ kind: 'retry' }).where(eq(cvWorkGrants.expertId, expertId)),
    cv_parses: ({ parseId }) =>
      db.update(cvParses).set({ attemptsUsed: 1 }).where(eq(cvParses.id, parseId)),
  };

  /** `cv_parses` always has one row to change. The others start empty. */
  async function setUp(table: string, how: string): Promise<Saved> {
    const { id: parseId, expertId } = await makeParse();
    const fileId = await makeCv(expertId);
    const saved = { expertId, parseId, fileId, opsId: (await makeUser(db, 'ops')).id };
    if (table === 'profile_fields') await fill.talent_profiles?.(saved);
    if (how === 'update' && table !== 'cv_parses') await fill[table]?.(saved);
    return saved;
  }

  it.each(
    Object.keys(fill).flatMap((table) => [
      [table, 'insert'],
      [table, 'update'],
    ]) as [string, string][],
  )('%s refuses an %s for an erased expert, but not for anyone else', async (table, how) => {
    const write = (how === 'insert' ? fill : change)[table];
    if (write === undefined) throw new Error('unknown table');
    const [erased, other] = [await setUp(table, how), await setUp(table, how)];
    await db.update(users).set({ anonymizedAt: new Date() }).where(eq(users.id, erased.expertId));
    expect(await rejectionOf(write(erased))).toEqual({
      code: SQLSTATE.restrictViolation,
      constraint: 'expert_personal_data_erased',
    });
    await write(other);
  });
});

describe('project_match_rules', () => {
  it('holds one list of rules per project', async () => {
    const ops = await makeUser(db, 'ops');
    const project = await makeProject(db, ops.id);
    const row = { projectId: project.id, items: {}, updatedBy: ops.id };
    expect(await sqlStateOf(db.insert(projectMatchRules).values(row))).toBe(
      SQLSTATE.checkViolation,
    );
    await db.insert(projectMatchRules).values({ ...row, items: [] });
    const second = db.insert(projectMatchRules).values({ ...row, items: [] });
    expect(await sqlStateOf(second)).toBe(SQLSTATE.uniqueViolation);
  });
});
