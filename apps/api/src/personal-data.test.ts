import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from '@aptura/domain';
import {
  eraseExpertPersonalData,
  events,
  fakePdfArtifacts,
  files,
  newId,
  notifications,
  sessions,
  uploadObjects,
  type Db,
} from '@aptura/db';
import { eq, sql } from 'drizzle-orm';
import { seedProspects } from './modules/outreach/demo.js';
import { cleanUpUploads } from './core/upload-cleanup.js';
import { expect, it, vi } from 'vitest';
import type { Context } from './context.js';
import { signIn, signOut, signUp } from './core/auth/service.js';
import { findSession, renewSession } from './core/auth/sessions.js';
import { cleanUpFakePdfs } from './core/cleanup.js';
import { BoundedTestBlob, smallPdf } from './core/files/file-test-fixtures.js';
import { confirmUpload, createViewUrl, requestUpload } from './core/files/service.js';
import { writeNotifications } from './modules/notifications/write-notifications.js';
import { createTestApp, insertAccount, TEST_PASSWORD } from './testing/app.js';
import { insertUser, useTestDatabase } from './testing/database.js';
import { raceErasure } from './testing/lock-race.js';

const database = useTestDatabase();
const upload = {
  purpose: 'document',
  contentType: 'application/pdf',
  bytes: smallPdf().byteLength,
} as const;

function context(db: Db, user: Context['user'], predecessor: string | null = null) {
  const { deps } = createTestApp(db, { ports: { blob: new BoundedTestBlob() } });
  return {
    ...deps,
    user,
    requestId: newId(),
    site: 'expert',
    wrongSite: false,
    http: {
      ip: '127.0.0.1',
      token: predecessor,
      userAgent: 'personal canary',
      setToken: vi.fn<(token: string) => void>(),
    },
  } satisfies Context;
}

it.each(['before', 'after'] as const)(
  'switches accounts with erasure %s predecessor revocation',
  async (when) => {
    const db = database.db;
    const previous = await insertAccount(db, 'expert');
    const next = await insertAccount(db, 'expert');
    const first = context(db, previous);
    await signIn(first, { email: previous.email, password: TEST_PASSWORD });
    const token = first.http.setToken.mock.calls.at(0)?.at(0);
    if (typeof token !== 'string') throw new Error('Missing predecessor cookie');
    const switching = context(db, previous, token);
    const { result } = await raceErasure(database, when, previous.id, (db) =>
      signIn({ ...switching, db }, { email: next.email, password: TEST_PASSWORD }),
    );
    expect(result).toMatchObject({ id: next.id });
    const audit = await db.select().from(events).where(eq(events.expertId, previous.id));
    expect(audit.filter(({ type }) => type === 'user.signed_out')).toHaveLength(
      when === 'after' ? 1 : 0,
    );
    expect(await db.select().from(sessions).where(eq(sessions.userId, previous.id))).toEqual([]);
    expect(await db.select().from(sessions).where(eq(sessions.userId, next.id))).toHaveLength(1);
  },
);

it.each([
  ['before', 'renewal'],
  ['after', 'renewal'],
  ['before', 'sign-out'],
  ['after', 'sign-out'],
] as const)('handles erasure %s session %s', async (when, operation) => {
  const db = database.db;
  const ctx = context(db, null);
  const person = await signUp(ctx, {
    email: `${newId()}@example.test`,
    password: TEST_PASSWORD,
    fullName: 'Personal Canary',
    termsVersion: CURRENT_TERMS_VERSION,
    privacyVersion: CURRENT_PRIVACY_VERSION,
  });
  const token = ctx.http.setToken.mock.calls.at(0)?.at(0);
  if (typeof token !== 'string') throw new Error('Missing session cookie');
  const session = await findSession(db, token);
  if (!session) throw new Error('Missing new session');
  const signOutContext = context(db, person, token);
  if (operation === 'renewal') {
    const { result } = await raceErasure(database, when, person.id, (db) =>
      renewSession(db, session),
    );
    expect(result).toBe(when === 'after');
  } else {
    await raceErasure(database, when, person.id, (db) => signOut({ ...signOutContext, db }));
  }
  expect(await db.select().from(sessions).where(eq(sessions.userId, person.id))).toEqual([]);
  await expect(signIn(ctx, { email: person.email, password: TEST_PASSWORD })).rejects.toMatchObject(
    {
      reason: 'invalid_credentials',
    },
  );
  const audit = await db.select().from(events).where(eq(events.expertId, person.id));
  expect(audit.filter(({ type }) => type === 'user.signed_out')).toHaveLength(
    when === 'after' && operation === 'sign-out' ? 1 : 0,
  );
});

it.each(['before', 'after'] as const)('handles erasure %s upload reservation', async (when) => {
  const db = database.db;
  const owner = await insertUser(db, 'expert');
  const ctx = context(db, owner);
  if (when === 'before') {
    await raceErasure(database, when, owner.id, async (db) => {
      await expect(requestUpload({ ...ctx, db }, owner, upload)).rejects.toMatchObject({
        reason: 'file_not_found',
      });
    });
    expect(await db.select().from(files).where(eq(files.ownerUserId, owner.id))).toEqual([]);
  } else {
    const {
      result: { fileId },
    } = await raceErasure(database, when, owner.id, (db) =>
      requestUpload({ ...ctx, db }, owner, upload),
    );
    const [file] = await db.select().from(files).where(eq(files.id, fileId));
    expect(file).toMatchObject({ deletedAt: expect.any(Date), uploadedAt: null, purgedAt: null });
  }
});

it.each(['before', 'after'] as const)('handles erasure %s upload confirmation', async (when) => {
  const db = database.db;
  const owner = await insertUser(db, 'expert');
  const ctx = context(db, owner);
  const { fileId } = await requestUpload(ctx, owner, upload);
  const [file] = await db.select().from(files).where(eq(files.id, fileId));
  if (!file) throw new Error('Missing upload');
  await ctx.ports.blob.put(file.storageKey, smallPdf(), upload.contentType);
  await raceErasure(
    database,
    when,
    owner.id,
    async (db) => {
      const confirmation = confirmUpload({ ...ctx, db }, owner, fileId);
      if (when === 'before') {
        await expect(confirmation).rejects.toMatchObject({ reason: 'file_not_found' });
      } else {
        await confirmation;
      }
    },
    { skipMatches: 2 },
  );
  const [saved] = await db.select().from(files).where(eq(files.id, fileId));
  expect(saved?.deletedAt).toBeInstanceOf(Date);
  expect(saved?.uploadedAt).toEqual(when === 'before' ? null : expect.any(Date));
});

it.each(['before', 'after'] as const)('handles erasure %s an ops file audit', async (when) => {
  const db = database.db;
  const owner = await insertUser(db, 'expert');
  const ops = await insertUser(db, 'ops');
  const ctx = context(db, ops);
  const id = newId();
  const key = `document/${owner.id}/${id}`;
  await db.insert(files).values({
    id,
    ownerUserId: owner.id,
    storageKey: key,
    kind: 'document',
    contentType: upload.contentType,
    sizeBytes: upload.bytes,
    uploadedAt: new Date(),
    checkedAt: new Date(),
  });
  await ctx.ports.blob.put(key, smallPdf(), upload.contentType);
  await raceErasure(database, when, owner.id, async (db) => {
    const view = createViewUrl({ ...ctx, db }, ops, id, 'document_review');
    if (when === 'before') {
      await expect(view).rejects.toMatchObject({ reason: 'file_not_found' });
    } else {
      await expect(view).resolves.toMatchObject({ url: expect.any(String), expiresInSeconds: 60 });
    }
  });
  const audit = await db.select().from(events).where(eq(events.subjectId, id));
  expect(audit.filter(({ type }) => type === 'file.viewed')).toHaveLength(when === 'after' ? 1 : 0);
});

it.each(['before', 'after'] as const)(
  'filters or removes one recipient erased %s fan-out',
  async (when) => {
    const db = database.db;
    const erased = await insertUser(db, 'expert');
    const retained = await insertUser(db, 'expert');
    const eventId = newId();
    await db.insert(events).values({
      id: eventId,
      actorRole: 'system',
      type: 'test.created',
      subjectType: 'user',
      subjectId: retained.id,
    });
    await raceErasure(
      database,
      when,
      erased.id,
      (db) =>
        db.transaction(async (tx) => {
          await writeNotifications(tx, eventId, [erased.id, retained.id], {
            channel: 'in_app',
            title: 'A notification',
            type: 'test.created',
          });
          const recipients = await tx
            .select()
            .from(notifications)
            .where(eq(notifications.eventId, eventId));
          expect(recipients.map(({ recipientUserId }) => recipientUserId).sort()).toEqual(
            (when === 'before' ? [retained.id] : [erased.id, retained.id]).sort(),
          );
        }),
      { writerLock: /select .* from "users" .* in \(\$1, \$2\).* for update$/i },
    );
    const saved = await db.select().from(notifications).where(eq(notifications.eventId, eventId));
    expect(saved.map(({ recipientUserId }) => recipientUserId)).toEqual([retained.id]);
  },
);

it('refuses sign-in when erasure commits after password verification', async () => {
  const db = database.db;
  const person = await insertAccount(db, 'expert');
  const ctx = context(db, person);
  const transact = db.transaction.bind(db);
  let attempted = 0;
  const spy = vi.spyOn(db, 'transaction').mockImplementation(async (work, options) => {
    attempted += 1;
    if (attempted === 2) {
      await transact((tx) => eraseExpertPersonalData(tx, person.id, { actorUserId: null }));
    }
    return transact(work, options);
  });
  try {
    await expect(
      signIn(ctx, { email: person.email, password: TEST_PASSWORD }),
    ).rejects.toMatchObject({
      reason: 'invalid_credentials',
    });
  } finally {
    spy.mockRestore();
  }
  expect(attempted).toBe(2);
  expect(ctx.http.setToken).not.toHaveBeenCalled();
  expect(await db.select().from(sessions).where(eq(sessions.userId, person.id))).toEqual([]);
});

it.each(['before', 'after'] as const)(
  'registers a new expert with erasure %s predecessor revocation',
  async (when) => {
    const db = database.db;
    const previous = await insertAccount(db, 'expert');
    const ctx = context(db, previous);
    await signIn(ctx, { email: previous.email, password: TEST_PASSWORD });
    const token = ctx.http.setToken.mock.calls.at(0)?.at(0);
    if (typeof token !== 'string') throw new Error('Missing predecessor cookie');
    const registering = context(db, previous, token);
    const { result: created } = await raceErasure(database, when, previous.id, (db) =>
      signUp(
        { ...registering, db },
        {
          email: `${newId()}@example.test`,
          password: TEST_PASSWORD,
          fullName: 'New Expert',
          termsVersion: CURRENT_TERMS_VERSION,
          privacyVersion: CURRENT_PRIVACY_VERSION,
        },
      ),
    );
    expect(await db.select().from(sessions).where(eq(sessions.userId, previous.id))).toEqual([]);
    expect(await db.select().from(sessions).where(eq(sessions.userId, created.id))).toHaveLength(1);
    const audit = await db.select().from(events).where(eq(events.expertId, previous.id));
    expect(audit.filter(({ type }) => type === 'user.signed_out')).toHaveLength(
      when === 'after' ? 1 : 0,
    );
  },
);

it('rejects moving a pending staging key to a different owner or declaring it uploaded', async () => {
  const { db } = database;
  const owner = await insertUser(db, 'expert');
  const other = await insertUser(db, 'expert');
  const { fileId } = await requestUpload(context(db, owner), owner, upload);
  await expect(
    db
      .update(files)
      .set({ ownerUserId: other.id, uploadedAt: new Date() })
      .where(eq(files.id, fileId)),
  ).rejects.toMatchObject({
    cause: { code: '23001', constraint_name: 'files_staging_key_reserved' },
  });
});

it.each(['present', 'storage error'] as const)(
  'refuses confirmation if the file changes owner during storage verification (%s)',
  async (outcome) => {
    const { db } = database;
    const owner = await insertUser(db, 'expert');
    const other = await insertUser(db, 'expert');
    const ctx = context(db, owner);
    const { fileId } = await requestUpload(ctx, owner, upload);
    const [file] = await db.select().from(files).where(eq(files.id, fileId));
    if (!file) throw new Error('Missing upload');
    const replacement = `document/imported/${newId()}`;
    const blob = ctx.ports.blob;
    await blob.put(file.storageKey, smallPdf(), upload.contentType);
    await blob.put(replacement, smallPdf(), upload.contentType);
    const head = blob.head.bind(blob);
    const spy = vi.spyOn(blob, 'head').mockImplementationOnce(async (key) => {
      const stored = await head(key);
      await db
        .update(files)
        .set({ ownerUserId: other.id, uploadedAt: new Date(), storageKey: replacement })
        .where(eq(files.id, fileId));
      if (outcome === 'storage error') throw new Error('Lost storage reply');
      return stored;
    });
    for (const id of [fileId, fileId, newId()]) {
      await expect(confirmUpload(ctx, owner, id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
        reason: 'file_not_found',
        message: 'This file does not exist.',
      });
    }
    expect(spy).toHaveBeenCalledTimes(1);
    const audit = await db.select().from(events).where(eq(events.subjectId, fileId));
    expect(audit.map(({ type }) => type)).toEqual(['file.upload_requested']);

    await db
      .update(uploadObjects)
      .set({ nextCleanupAt: new Date(0) })
      .where(eq(uploadObjects.fileId, fileId));
    await cleanUpUploads(db, blob, { limit: 100, signal: new AbortController().signal });
    const objects = await db.select().from(uploadObjects).where(eq(uploadObjects.fileId, fileId));
    expect(objects).toHaveLength(2);
    expect(objects.find(({ kind }) => kind === 'candidate')).toMatchObject({
      writeStartedAt: null,
      nextCleanupAt: null,
      cleanupAttempts: 1,
    });
    expect(await head(file.storageKey)).toBeUndefined();
    expect(await head(replacement)).toBeDefined();
    const [current] = await db.select().from(files).where(eq(files.id, fileId));
    expect(current).toMatchObject({
      ownerUserId: other.id,
      storageKey: replacement,
      deletedAt: null,
    });
  },
);

it('leaves a filed PDF to the file tombstone workflow even with a due cleanup record', async () => {
  const db = database.db;
  const owner = await insertUser(db, 'expert');
  const ctx = context(db, owner);
  const id = newId();
  const key = `document/contracts/${id}`;
  await db.insert(files).values({
    id,
    ownerUserId: owner.id,
    storageKey: key,
    kind: 'contract',
    contentType: 'application/pdf',
    sizeBytes: 1,
    uploadedAt: new Date(),
  });
  await db.insert(fakePdfArtifacts).values({
    storageKey: key,
    uploadUntil: new Date(0),
    nextCleanupAt: new Date(0),
    canPromote: false,
    retryDelete: true,
  });
  await ctx.ports.blob.put(key, Buffer.from('x'), 'application/pdf');
  await expect(cleanUpFakePdfs(db, ctx.ports.blob, new AbortController().signal)).resolves.toBe(0);
  expect(await ctx.ports.blob.head(key)).toMatchObject({ sizeBytes: 1 });
});

it('keeps prospect names and emails out of outreach event payloads', async () => {
  const db = database.db;
  await seedProspects(db);
  const rows = await db
    .select({ payload: events.payload })
    .from(events)
    .where(sql`split_part(${events.type}, '.', 1) IN ('prospect', 'prospect_source')`);
  expect(rows.length).toBeGreaterThan(5);
  for (const { payload } of rows) {
    expect(JSON.stringify(payload)).not.toMatch(/@|Ortiz|Chen|Price|example/);
  }
});
