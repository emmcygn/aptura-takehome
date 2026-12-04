import {
  applications,
  eraseExpertPersonalData,
  events,
  expertCvAttachments,
  expertProfiles,
  files,
  getApplicationCv,
  jobs,
  listApplicationCvs,
  newId,
  outboxMessages,
  users,
  type Db,
} from '@aptura/db';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { runLocalReset } from '@aptura/db/reset';
import { getDemoCvContents } from '@aptura/db/seed';
import { buildJobHandlers } from '../../job-handlers.js';
import { createTestApp } from '../../testing/app.js';
import { BoundedTestBlob } from './file-test-fixtures.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { toTrpcError } from '../../errors.js';
import { TRPCError } from '@trpc/server';
import { lockRace, raceErasure, userForUpdate } from '../../testing/lock-race.js';
import { cvContracts, materializeDemoCv } from '../../modules/experts/cv-service.js';

const database = useTestDatabase();
const userForNoKeyUpdate = /select .* from "users" .* for no key update$/i;
const refused = (reason: string) => ({ status: 'refused', reason });

async function fixture() {
  const db = database.db;
  const expert = await insertUser(db, 'expert');
  const ops = await insertUser(db, 'ops');
  const file = async (checked = true, ownerUserId = expert.id, kind: 'cv' | 'document' = 'cv') => {
    const id = newId();
    await db.insert(files).values({
      id,
      ownerUserId,
      kind,
      storageKey: `test/${id}`,
      contentType: 'text/plain',
      sizeBytes: 8,
      uploadedAt: new Date(),
      checkedAt: checked ? new Date() : null,
    });
    return id;
  };
  const draft = async () => {
    const jobId = newId();
    await db
      .insert(jobs)
      .values({ id: jobId, title: 'Test role', description: 'Test listing', createdBy: ops.id });
    const id = newId();
    await db.insert(applications).values({ id, expertId: expert.id, jobId });
    return id;
  };
  const attach = (fileId: string, activeDb = db) =>
    cvContracts.attachCv(activeDb, { expertId: expert.id, fileId });
  const submit = (id: string, activeDb = db) =>
    activeDb.transaction(async (tx) => {
      const [account] = await tx
        .select()
        .from(users)
        .where(eq(users.id, expert.id))
        .for('no key update');
      if (account?.status !== 'active') return false;
      await tx
        .select()
        .from(expertProfiles)
        .where(eq(expertProfiles.userId, expert.id))
        .for('key share');
      await tx
        .update(applications)
        .set({ submittedAt: new Date(), status: 'submitted' })
        .where(eq(applications.id, id));
      return true;
    });
  return { expert, file, draft, attach, submit };
}

describe('CV attachment and exact application evidence', () => {
  it('keeps first attachments and returns the submitted CV before any parse exists', async () => {
    const { expert, file, draft, attach, submit } = await fixture();
    const a = await file();
    const b = await file();
    const first = await draft();
    const second = await draft();
    const db = database.db;

    expect(await attach(a)).toEqual({ status: 'attached', fileId: a, parseId: null });
    expect(await attach(a)).toEqual({ status: 'already_attached', fileId: a, parseId: null });
    await submit(first);
    expect(await attach(b)).toEqual({ status: 'attached', fileId: b, parseId: null });
    await submit(second);
    expect(await attach(a)).toEqual(refused('cv_older_file'));
    const expected = [
      { applicationId: first, expertId: expert.id, fileId: a, state: 'available' },
      { applicationId: second, expertId: expert.id, fileId: b, state: 'available' },
    ];
    expect(await getApplicationCv(db, first)).toEqual(expected[0]);
    const page = await listApplicationCvs(db, { afterApplicationId: first, limit: 1 });
    expect(page.rows[0]).toEqual(expected[1]);
    expect(page.nextApplicationId).toBe(second);
    expect(await getApplicationCv(db, newId())).toBeNull();
    const attachments = await db
      .select()
      .from(expertCvAttachments)
      .where(eq(expertCvAttachments.expertId, expert.id));
    expect(attachments.map(({ fileId }) => fileId).sort()).toEqual([a, b].sort());
    const timeline = await db.select().from(events).where(eq(events.expertId, expert.id));
    expect(
      timeline.filter(({ type }) => type === 'expert.cv_attached').map(({ payload }) => payload),
    ).toEqual([{ fileId: a }, { fileId: b }]);
    const parses = await db
      .select({ fileId: sql<string>`${outboxMessages.payload}->>'fileId'` })
      .from(outboxMessages)
      .where(
        sql`${outboxMessages.jobName} = 'profile.parse' AND ${outboxMessages.payload}->>'expertId' = ${expert.id}`,
      );
    expect(parses.map(({ fileId }) => fileId).sort()).toEqual([a, b].sort());
    const [profile] = await db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expert.id));
    expect(profile).toMatchObject({ cvFileId: b, parsedCv: null });
  });

  it('refuses wrong owners and kinds, unchecked legacy files and blocked accounts', async () => {
    const { expert, file, draft, attach } = await fixture();
    const db = database.db;
    const other = await insertUser(db, 'expert');
    const ready = await file();
    expect(await attach(newId())).toEqual(refused('not_found'));
    expect(await attach(await file(true, other.id))).toEqual(refused('not_found'));
    expect(await attach(await file(true, expert.id, 'document'))).toEqual(refused('not_found'));
    expect(await attach(await file(false))).toEqual(refused('file_not_ready'));
    expect(await getApplicationCv(db, await draft())).toMatchObject({
      state: 'no_cv',
      fileId: null,
    });
    await db.update(users).set({ status: 'suspended' }).where(eq(users.id, expert.id));
    expect(await attach(ready)).toEqual(refused('account_blocked'));
  });

  it.each(['before', 'after'] as const)(
    'serializes attach %s submit on the expert row',
    async (when) => {
      const { expert, file, draft, attach, submit } = await fixture();
      const a = await file();
      const b = await file();
      const application = await draft();
      await attach(a);
      const select = (db: Db) => attach(b, db);
      const apply = (db: Db) => submit(application, db);
      if (when === 'before') {
        await lockRace(database, {
          first: select,
          second: apply,
          userId: expert.id,
          pauseAfter: userForUpdate,
          waitsOn: userForNoKeyUpdate,
        });
      } else {
        await lockRace(database, {
          first: apply,
          second: select,
          userId: expert.id,
          pauseAfter: userForNoKeyUpdate,
          waitsOn: userForUpdate,
        });
      }
      expect(await getApplicationCv(database.db, application)).toMatchObject({
        fileId: when === 'before' ? b : a,
      });
    },
  );

  it.each(['before', 'after'] as const)('serializes erasure %s attachment', async (when) => {
    const { expert, file, attach } = await fixture();
    const a = await file();
    const { result } = await raceErasure(database, when, expert.id, (db) => attach(a, db));
    expect(result).toMatchObject(
      when === 'before' ? refused('account_blocked') : { status: 'attached' },
    );
    const [profile] = await database.db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expert.id));
    expect(profile).toMatchObject({ cvFileId: null, parsedCv: null });
  });

  it.each(['before', 'after'] as const)('serializes erasure %s submission', async (when) => {
    const { expert, file, draft, attach, submit } = await fixture();
    const application = await draft();
    await attach(await file());
    const { result } = await raceErasure(
      database,
      when,
      expert.id,
      (db) => submit(application, db),
      { writerLock: userForNoKeyUpdate },
    );
    expect(result).toBe(when === 'after');
    expect(await getApplicationCv(database.db, application)).toMatchObject({
      state: 'erased',
      fileId: null,
    });
  });
});

it('acknowledges reversed and post-erasure deliveries without writing substitute facts', async () => {
  const { expert, file, attach } = await fixture();
  const a = await file();
  const b = await file();
  const db = database.db;
  await attach(a);
  await attach(b);
  const handlers = buildJobHandlers(createTestApp(db).deps);
  const deliver = async (fileId: string) => {
    const meta = { jobId: newId(), messageId: newId(), attempt: 1 };
    const handler = handlers['profile.parse'];
    if (handler === undefined) throw new Error('Missing compatibility handler');
    await handler({ expertId: expert.id, fileId }, meta);
  };
  await deliver(b);
  await deliver(a);
  const read = async () => {
    const [profile] = await db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expert.id));
    return profile;
  };
  expect(await read()).toMatchObject({ cvFileId: b, parsedCv: null, parsedCvAt: null });
  await db.transaction((tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }));
  await deliver(a);
  expect(await read()).toMatchObject({ cvFileId: null, parsedCv: null, parsedCvAt: null });
});

it('opens seeded application CVs and reuses only reserved objects over two full resets', async () => {
  const { db } = database;
  const blob = new BoundedTestBlob();
  const { deps } = createTestApp(db, { ports: { blob } });
  const unrelated = 'cv/other/original.txt';
  await blob.put(unrelated, Buffer.from('keep'), 'text/plain');
  const put = vi.spyOn(blob, 'put');
  const remove = vi.spyOn(blob, 'delete');
  let previousKeys: string[] | undefined;
  for (let pass = 0; pass < 2; pass++) {
    put.mockClear();
    await runLocalReset(
      db,
      { ...deps.env, SEED_PASSWORD: 'a made-up password for this test' },
      async () => {
        const contents = await getDemoCvContents(db);
        const first = contents[0];
        if (first === undefined) throw new Error('Missing demo CVs');
        const [submission] = await db
          .select({ id: applications.id })
          .from(applications)
          .where(eq(applications.cvFileId, first.fileId));
        if (submission === undefined) throw new Error('Missing demo application');
        expect(await getApplicationCv(db, submission.id)).toMatchObject({
          state: 'missing',
          fileId: null,
        });
        for (const cv of contents) await materializeDemoCv(deps, cv);
        for (const cv of contents) await materializeDemoCv(deps, cv);
        expect(await getApplicationCv(db, submission.id)).toMatchObject({
          state: 'available',
          fileId: first.fileId,
        });
        for (const cv of contents) {
          const [file] = await db.select().from(files).where(eq(files.id, cv.fileId));
          expect(file).toMatchObject({ sizeBytes: cv.bytes.length, checkedAt: expect.any(Date) });
          if (file === undefined) throw new Error('Missing demo file');
          expect(
            await blob.get(file.storageKey, {
              maxBytes: cv.bytes.length,
              signal: new AbortController().signal,
            }),
          ).toEqual(cv.bytes);
        }
        const keys = put.mock.calls.map(([key]) => key).sort();
        expect(new Set(keys).size).toBe(contents.length);
        expect(keys.every((key) => /^cv\/demo\/reset-\d+\.txt$/.test(key))).toBe(true);
        if (previousKeys !== undefined) expect(keys).toEqual(previousKeys);
        previousKeys = keys;
      },
    );
  }
  expect(remove).not.toHaveBeenCalled();
  expect(await blob.head(unrelated)).toMatchObject({ sizeBytes: 4 });
}, 30_000);

it('limits keyset pages to one statement and at most 100 rows', async () => {
  const { expert } = await fixture();
  const ops = await insertUser(database.db, 'ops');
  const db = database.db;
  const cursor = newId();
  const rows = Array.from({ length: 101 }, () => ({
    id: newId(),
    jobId: newId(),
    expertId: expert.id,
  }));
  await db.insert(jobs).values(
    rows.map(({ jobId }) => ({
      id: jobId,
      title: 'Test role',
      description: 'Listing',
      createdBy: ops.id,
    })),
  );
  await db.insert(applications).values(rows);

  const prepare = vi.spyOn(db._.session, 'prepareQuery');
  try {
    const first = await listApplicationCvs(db, { afterApplicationId: cursor, limit: 500 });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(first.rows.map(({ applicationId }) => applicationId)).toEqual(
      rows.slice(0, 100).map(({ id }) => id),
    );
    const second = await listApplicationCvs(db, {
      afterApplicationId: first.nextApplicationId,
      limit: 100,
    });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(second.rows.map(({ applicationId }) => applicationId)).toEqual(
      expect.arrayContaining(rows.slice(100).map(({ id }) => id)),
    );
    expect(second.rows.length).toBeLessThanOrEqual(100);
  } finally {
    prepare.mockRestore();
  }
});

it('keeps the submitted link and attachment history immutable when the file is missing', async () => {
  const { expert, file, draft, attach, submit } = await fixture();
  const a = await file();
  const b = await file();
  const applicationId = await draft();
  const db = database.db;
  await attach(a);
  await submit(applicationId);
  await attach(b);
  await expect(
    db.update(applications).set({ cvFileId: b }).where(eq(applications.id, applicationId)),
  ).rejects.toMatchObject({ cause: { constraint_name: 'applications_cv_link_immutable' } });
  await expect(
    db.delete(expertCvAttachments).where(eq(expertCvAttachments.expertId, expert.id)),
  ).rejects.toMatchObject({ cause: { constraint_name: 'expert_cv_attachments_append_only' } });
  await db.update(files).set({ deletedAt: new Date() }).where(eq(files.id, a));
  expect(await getApplicationCv(db, applicationId)).toEqual({
    applicationId,
    expertId: expert.id,
    state: 'missing',
    fileId: null,
  });
});

it('refuses a direct submit while erasure holds only the user lock', async () => {
  const { expert, file, draft, attach } = await fixture();
  const id = await draft();
  await attach(await file());
  await lockRace(database, {
    first: (db) =>
      db.transaction((tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null })),
    pauseAfter: userForUpdate,
    userId: expert.id,
    second: async (db) => {
      const save = db
        .update(applications)
        .set({ submittedAt: new Date(), status: 'submitted' })
        .where(eq(applications.id, id));
      const failure: unknown = await save.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({
        cause: { code: '55P03', constraint_name: 'applications_cv_user_busy' },
      });
      expect(
        toTrpcError(new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause: failure })).code,
      ).toBe('CONFLICT');
    },
    waitsOn: null,
  });
  const [row] = await database.db.select().from(applications).where(eq(applications.id, id));
  expect(row).toMatchObject({ submittedAt: null, cvFileId: null });
});

it('waits for file-only retirement and captures no CV when the retirement commits', async () => {
  const { file, draft, attach, submit } = await fixture();
  const fileId = await file();
  const id = await draft();
  await attach(fileId);
  await lockRace(database, {
    first: (db) =>
      db.transaction(async (tx) => {
        await tx.update(files).set({ deletedAt: new Date() }).where(eq(files.id, fileId));
      }),
    second: (db) => submit(id, db),
    waitsOn: /update "applications"/i,
  });
  expect(await getApplicationCv(database.db, id)).toMatchObject({ state: 'no_cv', fileId: null });
});

it('captures a CV while another transaction only holds an expert foreign-key lock', async () => {
  const { expert, file, draft, attach, submit } = await fixture();
  const fileId = await file();
  const id = await draft();
  await attach(fileId);
  await lockRace(database, {
    first: (db) =>
      db.transaction(async (tx) => {
        await tx
          .update(jobs)
          .set({ createdBy: expert.id })
          .where(eq(jobs.id, sql`(select job_id from applications where id = ${id}::uuid)`));
      }),
    second: async (db) => {
      expect(await submit(id, db)).toBe(true);
    },
    waitsOn: null,
  });
  expect(await getApplicationCv(database.db, id)).toMatchObject({ state: 'available', fileId });
});

it('locks the owner before publishing a local demo CV', async () => {
  const { db } = database;
  const owner = await insertUser(db, 'expert');
  const fileId = newId();
  const bytes = Buffer.from('synthetic CV');
  await db.insert(files).values({
    id: fileId,
    ownerUserId: owner.id,
    kind: 'cv',
    storageKey: 'cv/demo/reset-99.txt',
    sizeBytes: bytes.length,
    contentType: 'text/plain',
  });
  const { deps } = createTestApp(db);
  await lockRace(database, {
    first: (db) =>
      db.transaction((tx) => eraseExpertPersonalData(tx, owner.id, { actorUserId: null })),
    pauseAfter: userForUpdate,
    userId: owner.id,
    second: async (db) => {
      await expect(
        materializeDemoCv({ ...deps, db }, { fileId, bytes, contentType: 'text/plain' }),
      ).rejects.toMatchObject({ reason: 'file_not_found' });
    },
    waitsOn: userForUpdate,
  });
  const [file] = await db.select().from(files).where(eq(files.id, fileId));
  expect(file).toMatchObject({ checkedAt: null, deletedAt: expect.any(Date) });
});
