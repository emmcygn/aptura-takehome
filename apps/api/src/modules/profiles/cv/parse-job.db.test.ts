import { createHash } from 'node:crypto';
import {
  cvParses,
  cvWorkGrants,
  eraseExpertPersonalData,
  events,
  expertProfiles,
  files,
  newId,
  outboxMessages,
  profileFields,
  profileSuggestions,
  talentProfiles,
  users,
} from '@aptura/db';
import { LlmError, MemoryBlobStore, type LlmPort } from '@aptura/ports';
import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { buildJobHandlers } from '../../../job-handlers.js';
import { createTestApp } from '../../../testing/app.js';
import { insertUser, useTestDatabase } from '../../../testing/database.js';
import { lockRace, userForUpdate } from '../../../testing/lock-race.js';
import { textPdf } from './cv-fixtures.js';
import { CV_EXTRACT_QUEUE } from './limits.js';
import type { CvOutput } from './output.js';
import { ATTEMPTS, claimParse, finishParse, parseCv } from './parse-job.js';
import { demoOutput } from './reader.js';

/* Real Postgres. Every CV is made up, and no model is ever called. */

const database = useTestDatabase();
const SECRET = 'Zanzibar-private-detail';
const CV = `Sam Example\nSenior analyst ${SECRET}\nSkills: SQL, Excel and more made-up work`;
const OUTPUT: CvOutput = {
  ...demoOutput(''),
  headline: { quote: 'Senior analyst' },
  skills: [{ value: 'sql', quote: 'SQL, Excel' }],
};

type Generate = LlmPort['generateObject'];

async function setUp(generate?: () => Promise<unknown>) {
  const { db } = database;
  const blob = new MemoryBlobStore();
  const generateObject = vi.fn(generate ?? (() => Promise.resolve(OUTPUT)));
  const { deps } = createTestApp(db, {
    ports: { blob, llm: { generateObject: generateObject as unknown as Generate } },
  });
  const lines: string[] = [];
  const write = (...args: unknown[]) => void lines.push(JSON.stringify(args));
  const log = { info: write, warn: write, error: write } as unknown as typeof deps.log;
  const expert = await insertUser(db, 'expert');
  const expertId = expert.id;

  async function upload(content: string | Uint8Array = CV, contentType = 'text/plain') {
    const bytes = typeof content === 'string' ? Buffer.from(content) : content;
    const fileId = newId();
    const storageKey = `cv/${expertId}/${fileId}`;
    await blob.put(storageKey, bytes, contentType);
    await db.insert(files).values({
      id: fileId,
      ownerUserId: expertId,
      kind: 'cv',
      storageKey,
      contentType,
      sizeBytes: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      uploadedAt: new Date(),
      checkedAt: new Date(),
    });
    const result = await deps.seams.cv.attachCv(db, { expertId, fileId });
    expect(result).toMatchObject({ status: 'attached', parseId: null });
    return { expertId, fileId };
  }
  const parse = (cv: { expertId: string; fileId: string }) =>
    parseCv({ db, ports: deps.ports, log }, cv, 'anthropic');
  return {
    db,
    deps,
    blob,
    expertId,
    generateObject,
    lines,
    upload,
    parse,
    rows: () =>
      db
        .select()
        .from(cvParses)
        .where(eq(cvParses.expertId, expertId))
        .orderBy(asc(cvParses.uploadOrder)),
    suggestions: () =>
      db.select().from(profileSuggestions).where(eq(profileSuggestions.expertId, expertId)),
    grants: () => db.select().from(cvWorkGrants).where(eq(cvWorkGrants.expertId, expertId)),
    jobs: () =>
      db
        .select()
        .from(outboxMessages)
        .where(sql`${outboxMessages.payload}->>'expertId' = ${expertId}`),
    /** Makes a waiting parse due, or ends its lease, without a real wait. */
    skipWait: () =>
      db
        .update(cvParses)
        .set({
          nextAttemptAt: sql`CASE WHEN status = 'queued' THEN now() - interval '1 second' END`,
          leaseExpiresAt: sql`CASE WHEN status = 'processing' THEN now() - interval '1 second' END`,
        })
        .where(eq(cvParses.expertId, expertId)),
  };
}

const READY = {
  kind: 'ready',
  text: 'late text',
  coverage: { pages: null, unreadablePages: [], partial: false },
  profile: { ...demoOutput(''), headline: null, summary: null, yearsExperience: null },
  version: 'late',
} as unknown as Parameters<typeof finishParse>[2];

describe('reading a CV', () => {
  it('saves private suggestions with their quotes, and changes nothing else', async () => {
    const t = await setUp();
    const cv = await t.upload();
    const before = await t.db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, t.expertId));
    await t.parse(cv);

    const [row, ...others] = await t.rows();
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      fileId: cv.fileId,
      status: 'ready',
      uploadOrder: 1,
      attemptsUsed: 1,
      leaseToken: null,
      parserVersion: 'claude-opus-5-5-v1',
      truncated: false,
    });
    expect((await t.suggestions()).map(({ field, status }) => [field, status]).sort()).toEqual([
      ['headline', 'open'],
      ['skills', 'open'],
    ]);
    expect(await t.grants()).toMatchObject([{ kind: 'initial', parseId: row?.id }]);
    // Nothing is on the profile, and ranking only reads these.
    const id = t.expertId;
    expect(await t.db.select().from(expertProfiles).where(eq(expertProfiles.userId, id))).toEqual(
      before,
    );
    expect(await t.db.select().from(profileFields).where(eq(profileFields.expertId, id))).toEqual(
      [],
    );
    expect(await t.db.select().from(talentProfiles).where(eq(talentProfiles.expertId, id))).toEqual(
      [],
    );
  });

  it('puts only IDs and fixed codes in jobs, events and logs', async () => {
    const t = await setUp(() => Promise.reject(new Error(`provider said ${SECRET}`)));
    const cv = await t.upload();
    await t.parse(cv);
    expect(await t.rows()).toMatchObject([{ status: 'failed', failureCode: 'unavailable' }]);
    const jobs = await t.jobs();
    expect(jobs.length).toBeGreaterThan(1);
    for (const job of jobs) expect(job.payload).toEqual(cv);
    const saved = await t.db.select().from(events).where(eq(events.expertId, t.expertId));
    const everything = JSON.stringify([jobs, saved, t.lines]);
    expect(t.lines).toHaveLength(1);
    expect(everything).not.toMatch(/Zanzibar|Sam Example|Senior|provider said/);
  });

  it('has no transaction open while it reads the file or calls the model', async () => {
    const open: number[] = [];
    const t = await setUp(async () => {
      const [row] = await database.db.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND xact_start IS NOT NULL`);
      open.push(row?.count ?? -1);
      return OUTPUT;
    });
    await t.parse(await t.upload());
    expect(open).toEqual([0]);
  });

  it('saves a clear reason for files it cannot read, and never calls the model', async () => {
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const cases = [
      ['type_mismatch', Buffer.from('PK'), docx],
      ['no_text', textPdf([[]]), 'application/pdf'],
      ['encrypted', textPdf([['text']], '/Encrypt 9 0 R'), 'application/pdf'],
      ['corrupt', Buffer.from('%PDF-broken'), 'application/pdf'],
    ] as const;
    for (const [code, bytes, type] of cases) {
      const t = await setUp();
      await t.parse(await t.upload(bytes, type));
      expect(await t.rows()).toMatchObject([
        { status: 'failed', failureCode: code, text: null, result: null },
      ]);
      expect(t.generateObject).not.toHaveBeenCalled();
      expect(await t.suggestions()).toEqual([]);
    }
  });

  it('refuses bytes that changed after the upload, and a missing file', async () => {
    const changed = await setUp();
    const cv = await changed.upload();
    const other = Buffer.from(CV.replace('SQL', 'XXX'));
    await changed.blob.put(`cv/${cv.expertId}/${cv.fileId}`, other, 'text/plain');
    await changed.parse(cv);
    expect(await changed.rows()).toMatchObject([{ status: 'failed', failureCode: 'corrupt' }]);
    expect(changed.generateObject).not.toHaveBeenCalled();

    const missing = await setUp();
    const gone = await missing.upload();
    await missing.blob.delete(`cv/${gone.expertId}/${gone.fileId}`);
    await missing.parse(gone);
    expect(await missing.rows()).toMatchObject([{ failureCode: 'file_missing' }]);
  });

  it('finishes with no suggestions when the model finds nothing it can back up', async () => {
    const t = await setUp(() =>
      Promise.resolve({ ...OUTPUT, headline: { quote: 'Invented title' }, skills: [] }),
    );
    await t.parse(await t.upload());
    expect(await t.rows()).toMatchObject([{ status: 'ready' }]);
    expect(await t.suggestions()).toEqual([]);
  });
});

describe('who and what can be read', () => {
  const LOST = ['suspended', 'deactivated', 'blocked', 'erased'] as const;
  async function loseAccess(expertId: string, how: (typeof LOST)[number]) {
    const { db } = database;
    if (how === 'erased') {
      // The core step the other tests use. The app itself still refuses all erasure.
      await db.transaction((tx) => eraseExpertPersonalData(tx, expertId, { actorUserId: null }));
    } else if (how === 'blocked') {
      const changed = await db
        .update(expertProfiles)
        .set({ poolStatus: 'blocked' })
        .where(eq(expertProfiles.userId, expertId))
        .returning();
      expect(changed).toHaveLength(1);
    } else {
      const changed = await db
        .update(users)
        .set({ status: how })
        .where(eq(users.id, expertId))
        .returning();
      expect(changed).toMatchObject([{ status: how }]);
    }
  }

  it.each(LOST)('reads nothing if the expert is already %s', async (how) => {
    const t = await setUp();
    const cv = await t.upload();
    await loseAccess(t.expertId, how);
    await t.parse(cv);
    expect(await t.rows()).toEqual([]);
    expect(await t.grants()).toEqual([]);
    expect(t.generateObject).not.toHaveBeenCalled();
  });

  it.each(LOST)('saves nothing if the expert is %s while the model is working', async (how) => {
    const t = await setUp(async () => {
      await loseAccess(t.expertId, how);
      return OUTPUT;
    });
    const cv = await t.upload();
    await t.parse(cv);
    const [row] = await t.rows();
    expect(row).toMatchObject({ text: null, result: null });
    // Nothing can be written about an erased expert, so that row keeps its old status.
    expect(row?.status).toBe(how === 'erased' ? 'processing' : 'failed');
    expect(await t.suggestions()).toEqual([]);
    await t.parse(cv);
    expect(t.generateObject).toHaveBeenCalledTimes(1);
  });

  it('refuses another expert’s file, an unattached file and an ops account', async () => {
    const [a, b] = [await setUp(), await setUp()];
    const theirs = await b.upload();
    await a.upload();
    await a.parse({ expertId: a.expertId, fileId: theirs.fileId });
    const ops = await insertUser(a.db, 'ops');
    await a.parse({ expertId: ops.id, fileId: theirs.fileId });
    // Even if the profile points at a file that was never attached.
    const unattached = newId();
    await a.db.insert(files).values({
      id: unattached,
      ownerUserId: a.expertId,
      kind: 'cv',
      storageKey: `cv/${a.expertId}/${unattached}`,
      contentType: 'text/plain',
      sizeBytes: 5,
      uploadedAt: new Date(),
      checkedAt: new Date(),
    });
    await a.db
      .update(expertProfiles)
      .set({ cvFileId: unattached })
      .where(eq(expertProfiles.userId, a.expertId));
    await a.parse({ expertId: a.expertId, fileId: unattached });
    expect([...(await a.rows()), ...(await b.rows())]).toEqual([]);
    expect(a.generateObject).not.toHaveBeenCalled();
  });

  it('saves nothing if the file is deleted while the model is working', async () => {
    const t = await setUp(async () => {
      await database.db
        .update(files)
        .set({ deletedAt: new Date() })
        .where(eq(files.ownerUserId, t.expertId));
      return OUTPUT;
    });
    await t.parse(await t.upload());
    expect(await t.rows()).toMatchObject([{ status: 'failed', failureCode: 'file_missing' }]);
    expect(await t.suggestions()).toEqual([]);
  });

  it('reads at most 10 CVs a day', async () => {
    const t = await setUp();
    for (let i = 0; i < 11; i++) await t.parse(await t.upload(`${CV} ${i}`));
    const rows = await t.rows();
    expect(rows.map(({ status }) => status)).toEqual([
      ...Array.from({ length: 10 }, () => 'superseded'),
      'failed',
    ]);
    expect(rows.at(-1)?.failureCode).toBe('daily_limit');
    expect(await t.grants()).toHaveLength(10);
    expect(t.generateObject).toHaveBeenCalledTimes(10);
    expect((await t.suggestions()).filter(({ status }) => status === 'open')).toEqual([]);
  });
});

describe('repeated, late and replaced jobs', () => {
  it('reads a CV once, however many times the job is delivered', async () => {
    const t = await setUp();
    const cv = await t.upload();
    await Promise.all([t.parse(cv), t.parse(cv), t.parse(cv)]);
    await t.parse(cv);
    expect(t.generateObject).toHaveBeenCalledTimes(1);
    expect(await t.rows()).toHaveLength(1);
    expect(await t.grants()).toHaveLength(1);
    expect(await t.suggestions()).toHaveLength(2);
  });

  it('gives the claim to only one of several workers', async () => {
    const t = await setUp();
    const cv = await t.upload();
    const claims = await Promise.all([1, 2, 3, 4].map(() => claimParse(t.db, cv)));
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
  });

  it('never lets an old CV’s job replace a newer CV’s results', async () => {
    const t = await setUp();
    const old = await t.upload(`${CV} old`);
    const claim = await claimParse(t.db, old);
    if (claim === null) throw new Error('not claimed');
    const newer = await t.upload(`${CV} newer`);
    await t.parse(newer);
    // The old worker finishes late, then its job is delivered again.
    expect(await finishParse(t.db, claim, READY)).toBe(false);
    await t.parse(old);
    const rows = await t.rows();
    expect(rows.map(({ fileId, status }) => [fileId, status])).toEqual([
      [old.fileId, 'failed'],
      [newer.fileId, 'ready'],
    ]);
    expect(rows[0]?.text).toBeNull();
    const open = (await t.suggestions()).filter(({ status }) => status === 'open');
    expect(open.map(({ parseId }) => parseId)).toEqual([rows[1]?.id, rows[1]?.id]);
  });

  it('saves nothing if a newer CV is attached while the model is working', async () => {
    const t = await setUp(async () => {
      if (t.generateObject.mock.calls.length === 1) await t.upload(`${CV} newer`);
      return OUTPUT;
    });
    await t.parse(await t.upload());
    expect(await t.rows()).toMatchObject([{ status: 'failed', text: null }]);
    expect(await t.suggestions()).toEqual([]);
  });

  it('closes the older CV’s open suggestions as soon as a newer CV is claimed', async () => {
    const t = await setUp();
    await t.parse(await t.upload());
    await claimParse(t.db, await t.upload(`${CV} newer`));
    expect((await t.rows()).map(({ status }) => status)).toEqual(['superseded', 'processing']);
    expect((await t.suggestions()).map(({ status }) => status)).toEqual([
      'superseded',
      'superseded',
    ]);
  });

  it.each(['attach', 'save'] as const)(
    'keeps only the newer CV when %s gets the locks first',
    async (winner) => {
      const t = await setUp();
      const old = await t.upload();
      const claim = await claimParse(t.db, old);
      if (claim === null) throw new Error('not claimed');
      const newer = newId();
      await t.db.insert(files).values({
        id: newer,
        ownerUserId: t.expertId,
        kind: 'cv',
        storageKey: `cv/${t.expertId}/${newer}`,
        contentType: 'text/plain',
        sizeBytes: 5,
        uploadedAt: new Date(),
        checkedAt: new Date(),
      });
      const attach = (db: typeof t.db) =>
        t.deps.seams.cv.attachCv(db, { expertId: t.expertId, fileId: newer });
      const save = (db: typeof t.db) => finishParse(db, claim, READY);
      // The second waits for the first one's lock on the expert.
      await lockRace<unknown, unknown>(database, {
        first: winner === 'attach' ? attach : save,
        second: winner === 'attach' ? save : attach,
        userId: t.expertId,
        pauseAfter: userForUpdate,
        waitsOn: userForUpdate,
      });
      const [row] = await t.rows();
      expect(row).toMatchObject(
        winner === 'attach'
          ? { status: 'failed', failureCode: 'unavailable', text: null, result: null }
          : { status: 'ready' },
      );
      // Reading the newer CV closes anything saved just before it was attached.
      expect(await claimParse(t.db, { expertId: t.expertId, fileId: newer })).not.toBeNull();
      expect((await t.rows()).map(({ status }) => status)).toEqual([
        winner === 'attach' ? 'failed' : 'superseded',
        'processing',
      ]);
    },
  );

  it('fences off a worker whose lease ended, whether or not another took over', async () => {
    const t = await setUp();
    const cv = await t.upload();
    const first = await claimParse(t.db, cv);
    if (first === null) throw new Error('not claimed');
    await t.skipWait();
    expect(await finishParse(t.db, first, READY)).toBe(false);
    const second = await claimParse(t.db, cv);
    if (second === null) throw new Error('not reclaimed');
    expect(second.token).not.toBe(first.token);
    expect(await finishParse(t.db, first, READY)).toBe(false);
    expect(await t.rows()).toMatchObject([{ status: 'processing', attemptsUsed: 2, text: null }]);
    expect(await finishParse(t.db, second, { kind: 'failed', code: 'corrupt' })).toBe(true);
    expect(await finishParse(t.db, second, READY)).toBe(false);
  });

  it('queues a check for after each lease, so a crash cannot leave a CV waiting', async () => {
    const t = await setUp();
    const cv = await t.upload();
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      expect(await claimParse(t.db, cv)).not.toBeNull();
      // One from the upload, and one check for each claim.
      expect(await t.jobs()).toHaveLength(1 + attempt);
      await t.skipWait();
    }
    const [check] = (await t.jobs()).slice(-1);
    const delay = (check?.availableAt.getTime() ?? 0) - (check?.createdAt.getTime() ?? 0);
    expect(delay).toBeGreaterThan(90_000);
    expect(await claimParse(t.db, cv)).toBeNull();
    expect(await t.rows()).toMatchObject([
      { status: 'failed', failureCode: 'timeout', attemptsUsed: ATTEMPTS },
    ]);
  });

  it('retries temporary problems later, up to a fixed limit', async () => {
    const t = await setUp(() => Promise.reject(new LlmError('rate_limited')));
    const cv = await t.upload();
    for (let attempt = 1; attempt < ATTEMPTS; attempt++) {
      await t.parse(cv);
      expect(await t.rows()).toMatchObject([{ status: 'queued', attemptsUsed: attempt }]);
      // Too early, so this does nothing.
      await t.parse(cv);
      expect(t.generateObject).toHaveBeenCalledTimes(attempt);
      await t.skipWait();
    }
    await t.parse(cv);
    await t.parse(cv);
    expect(t.generateObject).toHaveBeenCalledTimes(ATTEMPTS);
    expect(await t.rows()).toMatchObject([{ status: 'failed', failureCode: 'unavailable' }]);
    expect(await t.grants()).toHaveLength(1);
  });

  it('waits when this process is busy reading, without using an attempt', async () => {
    const t = await setUp();
    const cv = await t.upload();
    const saved = { ...CV_EXTRACT_QUEUE };
    try {
      // No room at all: every read comes back busy.
      CV_EXTRACT_QUEUE.running = 0;
      CV_EXTRACT_QUEUE.waiting = 0;
      for (let i = 0; i < 5; i++) {
        await t.parse(cv);
        expect(await t.rows()).toMatchObject([{ status: 'queued', attemptsUsed: 0 }]);
        await t.skipWait();
      }
      expect(t.generateObject).not.toHaveBeenCalled();
      // The upload's job, then a check and a follow-up for each busy try.
      expect(await t.jobs()).toHaveLength(1 + 5 * 2);
    } finally {
      Object.assign(CV_EXTRACT_QUEUE, saved);
    }
    await t.parse(cv);
    expect(await t.rows()).toMatchObject([{ status: 'ready', attemptsUsed: 1 }]);
    expect(t.generateObject).toHaveBeenCalledTimes(1);
  });

  it('reads a burst of 20 CVs in the end, none failed and none using a second attempt', async () => {
    const all = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const t = await setUp();
        return { t, cv: await t.upload() };
      }),
    );
    let sawBusy = false;
    for (let round = 0; round < 20; round++) {
      const open: typeof all = [];
      for (const item of all) {
        const [row] = await item.t.rows();
        if (row?.status !== 'ready') open.push(item);
        expect(row?.status).not.toBe('failed');
        expect(row?.attemptsUsed ?? 0).toBeLessThanOrEqual(1);
      }
      if (open.length === 0) break;
      for (const { t } of open) {
        const [row] = await t.rows();
        if (row?.status === 'queued' && row.attemptsUsed === 0 && round > 0) sawBusy = true;
      }
      await Promise.all(open.map(({ t }) => t.skipWait()));
      await Promise.all(open.map(({ t, cv }) => t.parse(cv)));
    }
    // More than one runs and eight wait, so some were told busy and came back.
    expect(sawBusy).toBe(true);
    for (const { t } of all) {
      expect(await t.rows()).toMatchObject([{ status: 'ready', attemptsUsed: 1 }]);
    }
  }, 240_000);

  it.each(['refused', 'truncated', 'bad_output', 'rejected'] as const)(
    'does not pay for another try after %s',
    async (code) => {
      const t = await setUp(() => Promise.reject(new LlmError(code)));
      const cv = await t.upload();
      await t.parse(cv);
      await t.parse(cv);
      expect(t.generateObject).toHaveBeenCalledTimes(1);
      expect(await t.rows()).toMatchObject([{ status: 'failed', failureCode: 'unavailable' }]);
    },
  );
});

describe('the worker’s switch', () => {
  async function deliver(env: object) {
    const t = await setUp();
    const cv = await t.upload();
    const deps = { ...t.deps, env: { ...t.deps.env, ...env } };
    const jobId = newId();
    await buildJobHandlers(deps)['profile.parse']?.(cv, { jobId, messageId: jobId, attempt: 1 });
    return t;
  }

  it('is off by default, so the upload works and nothing is read', async () => {
    for (const env of [{}, { CV_PARSING: 'off' }, { LLM_PROVIDER: 'anthropic' }]) {
      const t = await deliver(env);
      expect(await t.rows()).toEqual([]);
      expect(await t.grants()).toEqual([]);
      expect(t.generateObject).not.toHaveBeenCalled();
    }
  });

  it('marks demo results, and never calls the model for them', async () => {
    const t = await deliver({ CV_PARSING: 'demo' });
    expect(await t.rows()).toMatchObject([{ status: 'ready', parserVersion: 'demo-v1' }]);
    expect(t.generateObject).not.toHaveBeenCalled();
  });

  it('needs the real provider as well as the real switch', async () => {
    const t = await deliver({ CV_PARSING: 'anthropic', LLM_PROVIDER: 'fake' });
    expect(await t.rows()).toEqual([]);
    const real = await deliver({ CV_PARSING: 'anthropic', LLM_PROVIDER: 'anthropic' });
    expect(real.generateObject).toHaveBeenCalledTimes(1);
    expect(await real.rows()).toMatchObject([{ parserVersion: 'claude-opus-5-5-v1' }]);
  });
});
