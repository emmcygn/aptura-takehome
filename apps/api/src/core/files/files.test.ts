import {
  appendEventRow,
  events,
  files,
  applications,
  eraseExpertPersonalData,
  expertProfiles,
  getApplicationCv,
  jobs,
  lockExpertForPersonalData,
  uploadObjects,
  newId,
  outboxMessages,
  rateLimits,
  users,
  type Db,
  type UserRole,
} from '@aptura/db';
import { BlobPutRejectedError, S3BlobStore, UPLOAD_LIMITS, type BlobStore } from '@aptura/ports';
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTestApp,
  insertAccount,
  TestBrowser,
  type TestApp,
  withTestReplica,
} from '../../testing/app.js';
import { latch, lockRace, raceErasure, userForUpdate } from '../../testing/lock-race.js';
import { useTestDatabase } from '../../testing/database.js';
import { readEvent } from '../events/read-event.js';
import { confirmUpload, createViewUrl, saveSignedContractFile } from './service.js';
import { BoundedTestBlob, PDF, smallPdf } from './file-test-fixtures.js';
import { cleanUpUploads } from '../upload-cleanup.js';

const database = useTestDatabase();

let target: TestApp;

beforeEach(async () => {
  target = createTestApp(database.db, { ports: { blob: new BoundedTestBlob() } });
  await database.db.delete(rateLimits);
});

interface Person {
  id: string;
  role: UserRole;
  browser: TestBrowser;
}

async function signedIn(role: UserRole, on: TestApp<BlobStore> = target): Promise<Person> {
  const user = await insertAccount(database.db, role);
  const browser = new TestBrowser(on);
  expect((await browser.signIn(role, user.email)).status).toBe(200);
  return { id: user.id, role, browser };
}

interface Upload {
  fileId: string;
  url: string;
  headers: Record<string, string>;
}

const request = (person: Person, input: Record<string, unknown> = {}) =>
  person.browser.mutate<Upload>(person.role, 'files.requestUpload', {
    purpose: person.role === 'ops' ? 'document' : 'cv',
    contentType: PDF,
    bytes: 4,
    ...input,
  });
const confirm = (person: Person, fileId: string) =>
  person.browser.mutate(person.role, 'files.confirmUpload', { fileId });
const view = (person: Person, fileId: string) =>
  person.browser.mutate<{ url: string; expiresInSeconds: number }>(
    person.role,
    'files.createViewUrl',
    { fileId },
  );

async function requested(person: Person, input?: Record<string, unknown>): Promise<Upload> {
  const { data, raw } = await request(person, input);
  if (data === undefined) throw new Error(raw);
  return data;
}

async function uploaded(person: Person): Promise<string> {
  const bytes = smallPdf();
  const upload = await requested(person, { purpose: 'document', bytes: bytes.length });
  await target.deps.ports.blob.simulateUpload(upload.url, upload.headers, bytes);
  expect((await confirm(person, upload.fileId)).status).toBe(200);
  return upload.fileId;
}

async function fileRow(fileId: string) {
  const [row] = await database.db.select().from(files).where(eq(files.id, fileId));
  if (row === undefined) throw new Error('no such file');
  return row;
}

const fileEvents = (fileId: string) =>
  database.db
    .select()
    .from(events)
    .where(and(eq(events.subjectId, fileId), like(events.type, 'file.%')))
    .orderBy(events.occurredAt, events.id);

describe('requestUpload', () => {
  it('signs exactly the declared size and type, under a key made of ids only', async () => {
    const expert = await signedIn('expert');
    const presign = vi.spyOn(target.deps.ports.blob, 'presignUpload');

    const upload = await requested(expert, { bytes: 1234 });

    const key = `staging/cv/${expert.id}/${upload.fileId}`;
    expect(presign).toHaveBeenCalledWith({ key, contentType: PDF, maxBytes: 1234 });
    expect(upload.headers).toMatchObject({ 'Content-Type': PDF, 'Content-Length': '1234' });
    expect(await fileRow(upload.fileId)).toMatchObject({
      ownerUserId: expert.id,
      storageKey: key,
      sizeBytes: 1234,
      originalFilename: null,
      uploadedAt: null,
    });
  });

  it.each([
    ['a 200 MB CV', { bytes: 200 * 1024 * 1024 }, 'upload_too_large'],
    ['one byte too many', { bytes: UPLOAD_LIMITS['staging/cv/'].maxBytes + 1 }, 'upload_too_large'],
    ['an .exe', { contentType: 'application/x-msdownload' }, 'upload_type_not_allowed'],
    ['a video as a CV', { contentType: 'video/mp4' }, 'upload_type_not_allowed'],
    ['an empty file', { bytes: 0 }, 'invalid_input'],
    ['a fraction of a byte', { bytes: 1.5 }, 'invalid_input'],
    ['another purpose', { purpose: 'identity_document' }, 'invalid_input'],
    ['a file name', { filename: '../../ines-castillo.pdf' }, 'invalid_input'],
  ])('rejects %s before a link exists', async (_name, input, reason) => {
    const expert = await signedIn('expert');
    const presign = vi.spyOn(target.deps.ports.blob, 'presignUpload');

    const result = await request(expert, input);

    expect(result.status).toBe(400);
    expect(result.error?.data.reason).toBe(reason);
    expect(presign).not.toHaveBeenCalled();
    const rows = await database.db.select().from(files).where(eq(files.ownerUserId, expert.id));
    expect(rows).toEqual([]);
  });

  it('accepts the three CV types at the size limit', async () => {
    const expert = await signedIn('expert');
    for (const contentType of UPLOAD_LIMITS['staging/cv/'].contentTypes) {
      const result = await request(expert, {
        contentType,
        bytes: UPLOAD_LIMITS['staging/cv/'].maxBytes,
      });
      expect(result.status).toBe(200);
    }
  });

  it('offers each role only what it needs', async () => {
    const expert = await signedIn('expert');
    const ops = await signedIn('ops');
    const video = { purpose: 'video', contentType: 'video/webm' };
    const status = async (person: Person, input: Record<string, unknown>) =>
      (await request(person, input)).status;

    expect(await status(expert, video)).toBe(403);
    expect(await status(expert, { purpose: 'document' })).toBe(200);
    expect(await status(ops, { purpose: 'document' })).toBe(200);
    expect(await status(ops, { purpose: 'cv' })).toBe(403);
    expect(await status(ops, video)).toBe(403);
  });

  it('needs a signed-in user, and is limited per user', async () => {
    const stranger = { id: '', role: 'expert', browser: new TestBrowser(target) } as const;
    expect((await request(stranger)).status).toBe(401);

    const expert = await signedIn('expert');
    const statuses: number[] = [];
    for (let call = 1; call <= 31; call += 1) statuses.push((await request(expert)).status);
    expect(statuses).toEqual([...Array<number>(30).fill(200), 429]);
    expect((await request(await signedIn('expert'))).status).toBe(200);
  });
});

describe('confirmUpload', () => {
  it('confirms once when called at the same time and again later', async () => {
    const expert = await signedIn('expert');
    const bytes = smallPdf();
    const upload = await requested(expert, { bytes: bytes.length });
    await target.deps.ports.blob.simulateUpload(upload.url, upload.headers, bytes);

    const results = await Promise.all([1, 2, 3].map(() => confirm(expert, upload.fileId)));
    results.push(await confirm(expert, upload.fileId));

    expect(results.map((result) => result.status)).toEqual([200, 200, 200, 200]);
    expect((await fileRow(upload.fileId)).uploadedAt).not.toBeNull();
    const recorded = await fileEvents(upload.fileId);
    expect(recorded.map((event) => event.type).sort()).toEqual([
      'file.upload_requested',
      'file.uploaded',
    ]);
    expect(recorded[0]?.expertId).toBe(expert.id);
  });

  it('checks stored bytes without calling the unbounded reader', async () => {
    const expert = await signedIn('expert');
    const get = vi.spyOn(target.deps.ports.blob, 'get');
    const put = vi.spyOn(target.deps.ports.blob, 'put');
    const fileId = await uploaded(expert);
    const [, , , signal] = put.mock.lastCall ?? [];

    expect(signal).toBeInstanceOf(AbortSignal);
    expect(get.mock.calls).toEqual([
      [`staging/document/${expert.id}/${fileId}`, { maxBytes: smallPdf().byteLength, signal }],
    ]);
    expect(get.mock.lastCall?.[1]?.signal).toBe(signal);
  });

  it('refuses a missing object, another size and another type', async () => {
    const expert = await signedIn('expert');
    const { blob } = target.deps.ports;
    const missing = await requested(expert);
    const bigger = await requested(expert);
    const retyped = await requested(expert);
    await blob.put((await fileRow(bigger.fileId)).storageKey, new Uint8Array(5), PDF);
    await blob.put((await fileRow(retyped.fileId)).storageKey, new Uint8Array(4), 'text/html');

    const reason = async (upload: Upload) => {
      const result = await confirm(expert, upload.fileId);
      expect(result.status).toBe(412);
      expect((await fileRow(upload.fileId)).uploadedAt).toBeNull();
      return result.error?.data.reason;
    };
    expect(await reason(missing)).toBe('upload_missing');
    expect(await reason(bigger)).toBe('upload_mismatch');
    expect(await reason(retyped)).toBe('upload_mismatch');
  });

  it("answers the same for someone else's file and for none, for both roles", async () => {
    const owner = await signedIn('expert');
    const { fileId } = await requested(owner);

    for (const person of [await signedIn('expert'), await signedIn('ops')]) {
      const theirs = await confirm(person, fileId);
      const none = await confirm(person, newId());
      expect([theirs.status, none.status]).toEqual([404, 404]);
      expect(theirs.error?.message).toBe(none.error?.message);
      expect(theirs.error?.data.reason).toBe(none.error?.data.reason);
    }
  });

  it('does not confirm a file that is deleted while its object is being checked', async () => {
    const expert = await signedIn('expert');
    const bytes = smallPdf();
    const upload = await requested(expert, { bytes: bytes.length });
    const { blob } = target.deps.ports;
    await blob.simulateUpload(upload.url, upload.headers, bytes);
    vi.spyOn(blob, 'head').mockImplementation(async () => {
      await database.db
        .update(files)
        .set({ deletedAt: new Date() })
        .where(eq(files.id, upload.fileId));
      return { sizeBytes: bytes.length, contentType: PDF };
    });

    expect((await confirm(expert, upload.fileId)).status).toBe(404);

    expect((await fileRow(upload.fileId)).uploadedAt).toBeNull();
    const recorded = await fileEvents(upload.fileId);
    expect(recorded.map((event) => event.type)).toEqual(['file.upload_requested']);
  });
});

describe('createViewUrl', () => {
  it('gives an expert a short link to their own file only and records their view', async () => {
    const owner = await signedIn('expert');
    const fileId = await uploaded(owner);

    const own = await view(owner, fileId);

    expect(own.data?.expiresInSeconds).toBe(60);
    expect(own.data?.url).toContain('ttl=60');
    expect((await view(await signedIn('expert'), fileId)).status).toBe(404);
    const views = (await fileEvents(fileId)).filter((event) => event.type === 'file.viewed');
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ actorUserId: owner.id, expertId: owner.id });
    expect(views[0]?.payload).toEqual({ fileId, purpose: 'self_service' });
    const [audit] = views;
    if (audit === undefined) throw new Error('missing view event');
    const jobs = await database.db
      .select()
      .from(outboxMessages)
      .where(
        and(
          eq(outboxMessages.jobName, 'notification.dispatch'),
          sql`${outboxMessages.payload}->>'eventId' = ${audit.id}`,
        ),
      );
    expect(jobs).toMatchObject([{ payload: { eventId: audit.id }, requestId: audit.requestId }]);
  });

  it('records every time ops opens an expert file, without the link', async () => {
    const owner = await signedIn('expert');
    const ops = await signedIn('ops');
    const fileId = await uploaded(owner);

    await view(ops, fileId);
    await view(ops, fileId);

    const views = (await fileEvents(fileId)).filter((event) => event.type === 'file.viewed');
    expect(views).toHaveLength(2);
    for (const event of views) {
      expect(event).toMatchObject({
        actorUserId: ops.id,
        actorRole: 'ops',
        expertId: owner.id,
        payload: { fileId, purpose: 'document_review' },
      });
      const jobs = await database.db
        .select()
        .from(outboxMessages)
        .where(
          and(
            eq(outboxMessages.jobName, 'notification.dispatch'),
            sql`${outboxMessages.payload}->>'eventId' = ${event.id}`,
          ),
        );
      expect(jobs).toMatchObject([{ payload: { eventId: event.id }, requestId: event.requestId }]);
    }
  });

  it('returns no URL and leaves no event if storage cannot sign the link', async () => {
    const owner = await signedIn('expert');
    const fileId = await uploaded(owner);
    vi.spyOn(target.deps.ports.blob, 'presignDownload').mockRejectedValueOnce(
      new Error('private-signing-error-7a9c'),
    );
    const result = await view(owner, fileId);
    expect(result.status).toBe(500);
    expect(result.data).toBeUndefined();
    expect(result.raw).not.toContain('private-signing-error-7a9c');
    expect((await fileEvents(fileId)).map((event) => event.type)).not.toContain('file.viewed');
  });

  it('returns file_not_found if retirement takes place during failed download signing', async () => {
    const owner = await signedIn('expert');
    const fileId = await uploaded(owner);
    vi.spyOn(target.deps.ports.blob, 'presignDownload').mockImplementationOnce(async () => {
      await database.db.update(files).set({ deletedAt: new Date() }).where(eq(files.id, fileId));
      throw new Error('Private signing failure');
    });
    const result = await view(owner, fileId);
    expect(result.status).toBe(404);
    expect(result.error?.data.reason).toBe('file_not_found');
    expect((await fileEvents(fileId)).map(({ type }) => type)).not.toContain('file.viewed');
  });

  it('gives ops no link when the view cannot be recorded', async () => {
    const ops = await signedIn('ops');
    const fileId = await uploaded(await signedIn('expert'));
    const transaction = database.db.transaction.bind(database.db);
    const rollback = vi.spyOn(database.db, 'transaction').mockImplementationOnce((work, config) =>
      transaction(async (tx) => {
        await work(tx);
        throw new Error('audit transaction cannot commit');
      }, config),
    );
    try {
      const result = await view(ops, fileId);
      expect(result.status).toBe(500);
      expect(result.raw).not.toContain('memory://');
      expect((await fileEvents(fileId)).map((event) => event.type)).not.toContain('file.viewed');
    } finally {
      rollback.mockRestore();
    }
  });

  it('hides files that are not uploaded yet or deleted, from both roles', async () => {
    const owner = await signedIn('expert');
    const ops = await signedIn('ops');
    const { fileId: pending } = await requested(owner);
    const deleted = await uploaded(owner);
    await database.db.update(files).set({ deletedAt: new Date() }).where(eq(files.id, deleted));

    for (const person of [owner, ops]) {
      expect((await view(person, pending)).status).toBe(404);
      expect((await view(person, deleted)).status).toBe(404);
    }
  });
});

describe('with MinIO', () => {
  it('uploads, refuses another size, confirms and downloads', async () => {
    const blob = new S3BlobStore(target.deps.env);
    const real = createTestApp(database.db, { ports: { blob } });
    const expert = await signedIn('expert', real);
    const body = new TextEncoder().encode('my cv');
    const upload = await requested(expert, { contentType: 'text/plain', bytes: body.byteLength });
    const { storageKey } = await fileRow(upload.fileId);
    // Browsers set Content-Length themselves and do not let scripts do it.
    const headers = { 'Content-Type': upload.headers['Content-Type'] ?? '' };
    const put = (data: string | Uint8Array<ArrayBuffer>) =>
      fetch(upload.url, { method: 'PUT', headers, body: data });
    try {
      expect((await put('a longer body than declared')).ok).toBe(false);
      expect((await confirm(expert, upload.fileId)).error?.data.reason).toBe('upload_missing');

      expect((await put(body)).ok).toBe(true);
      expect((await confirm(expert, upload.fileId)).status).toBe(200);

      const { data } = await expert.browser.mutate<{ url: string }>(
        'expert',
        'files.viewCvOriginal',
        { fileId: upload.fileId },
      );
      expect((await put('newcv')).ok).toBe(true);
      expect(await (await fetch(data?.url ?? '')).text()).toBe('my cv');
    } finally {
      const current = await fileRow(upload.fileId);
      await Promise.all([blob.delete(storageKey), blob.delete(current.storageKey)]);
    }
  });
});

it.each(['before', 'after'] as const)('orders ops suspension %s link issuance', async (when) => {
  const owner = await signedIn('expert');
  const fileId = await uploaded(owner);
  const ops = await signedIn('ops');
  const staffShare = /select .* from "users" .* for share$/i;
  const suspendQuery = /update "users" set "status" = /i;
  const suspend = (db: Db) =>
    db.transaction(async (tx) => {
      await tx.update(users).set({ status: 'suspended' }).where(eq(users.id, ops.id));
    });
  const issue = (db: Db) =>
    createViewUrl(
      {
        ...target.deps,
        db,
        user: ops,
        requestId: newId(),
        site: 'ops',
        wrongSite: false,
        http: { token: null, ip: '127.0.0.1', userAgent: null, setToken: vi.fn() },
      },
      ops,
      fileId,
      'document_review',
    );

  if (when === 'before') {
    await lockRace(database, {
      first: suspend,
      second: async (db) => {
        await expect(issue(db)).rejects.toMatchObject({ reason: 'file_not_found' });
      },
      waitsOn: staffShare,
    });
  } else {
    await lockRace(database, {
      first: async (db) => {
        await expect(issue(db)).resolves.toMatchObject({ url: expect.any(String) });
      },
      pauseAfter: staffShare,
      second: suspend,
      waitsOn: suspendQuery,
    });
  }
  const [staff] = await database.db.select().from(users).where(eq(users.id, ops.id));
  expect(staff?.status).toBe('suspended');
  expect((await fileEvents(fileId)).filter(({ type }) => type === 'file.viewed')).toHaveLength(
    when === 'before' ? 0 : 1,
  );
});

it.each(['during', 'after'] as const)('orders file deletion %s signing and audit', async (when) => {
  const owner = await signedIn('expert');
  const fileId = await uploaded(owner);
  const blob = target.deps.ports.blob;
  const fileLock = /select .* from "files" .* for share$/i;
  const deletion = /update "files" set "deleted_at" = /i;
  const retire = (db: Db) =>
    db.transaction(async (tx) => {
      await tx.update(files).set({ deletedAt: new Date() }).where(eq(files.id, fileId));
    });
  const issue = (db: Db) =>
    withTestReplica(db, owner.browser, (browser) => view({ ...owner, browser }, fileId), { blob });

  if (when === 'during') {
    const signing = latch();
    const [, result] = await lockRace(database, {
      first: async (db) => {
        await signing.promise;
        return retire(db);
      },
      second: async (db, firstPaused) => {
        const sign = vi.spyOn(blob, 'presignDownload').mockImplementationOnce(async () => {
          signing.resolve();
          await firstPaused;
          return 'https://example.test/stale-link';
        });
        try {
          return await issue(db);
        } finally {
          signing.resolve();
          sign.mockRestore();
        }
      },
      startSecondEarly: true,
      waitsOn: fileLock,
    });
    expect(result.status).toBe(404);
    expect(result.raw).not.toContain('stale-link');
  } else {
    const [result] = await lockRace(database, {
      first: issue,
      pauseAfter: fileLock,
      second: retire,
      waitsOn: deletion,
    });
    expect(result.status).toBe(200);
    expect(result.data?.url).toBeTypeOf('string');
  }
  expect((await fileRow(fileId)).deletedAt).toBeInstanceOf(Date);
  expect((await fileEvents(fileId)).filter(({ type }) => type === 'file.viewed')).toHaveLength(
    when === 'during' ? 0 : 1,
  );
});

it('charges each view in batches across replicas before signing or writing audit jobs', async () => {
  const owner = await signedIn('expert');
  const fileId = await uploaded(owner);
  const replica = createTestApp(database.db);
  const signing = [
    vi.spyOn(target.deps.ports.blob, 'presignDownload'),
    vi.spyOn(replica.deps.ports.blob, 'presignDownload'),
  ];
  const viewBatch = (app: TestApp) =>
    app.app.inject({
      method: 'POST',
      url: '/api/trpc/files.createViewUrl,files.createViewUrl?batch=1',
      headers: {
        cookie: [...owner.browser.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        'x-aptura-app': 'expert',
        origin: app.deps.env.EXPERT_APP_URL,
      },
      payload: { 0: { fileId }, 1: { fileId } },
    });
  for (let i = 0; i < 15; i++)
    expect((await viewBatch(i % 2 === 0 ? target : replica)).statusCode).toBe(200);
  const refused = await viewBatch(replica);
  expect(refused.statusCode).toBe(429);
  expect(refused.body).not.toContain('ttl=60');
  expect(signing.reduce((total, spy) => total + spy.mock.calls.length, 0)).toBe(30);
  const [audit] = await database.db.execute<{ views: string; jobs: string }>(sql`
    SELECT count(DISTINCT e.id) AS views, count(o.id) AS jobs
    FROM events e JOIN outbox_messages o ON o.payload->>'eventId' = e.id::text
    WHERE e.type = 'file.viewed' AND e.subject_id = ${fileId}::uuid
  `);
  expect(audit).toEqual({ views: '30', jobs: '30' });
});

it('normalizes historical file-kind payloads using the recorded actor role', async () => {
  const owner = await signedIn('expert');
  const ops = await signedIn('ops');
  const fileId = await uploaded(owner);
  for (const [person, payload, purpose] of [
    [owner, { kind: 'cv' }, 'self_service'],
    [ops, { fileId, purpose: 'cv' }, 'document_review'],
  ] as const) {
    const id = newId();
    await database.db.transaction((tx) =>
      appendEventRow(tx, {
        id,
        type: 'file.viewed',
        subjectType: 'file',
        subjectId: fileId,
        actorUserId: person.id,
        actorRole: person.role,
        expertId: owner.id,
        payload,
      }),
    );
    expect((await readEvent(database.db, id, 'file.viewed')).payload).toEqual({ fileId, purpose });
  }
});

it('limits total views by an ops actor even when the next file has no prior views', async () => {
  const ops = await signedIn('ops');
  const otherOps = await signedIn('ops');
  const owner = await signedIn('expert');
  const firstId = await uploaded(owner);
  const existing = await fileRow(firstId);
  const nextId = newId();
  await database.db.insert(files).values({
    id: nextId,
    ownerUserId: owner.id,
    kind: existing.kind,
    storageKey: `test-final/${nextId}`,
    contentType: PDF,
    sizeBytes: 4,
    uploadedAt: new Date(),
    checkedAt: new Date(),
  });
  expect((await view(ops, firstId)).status).toBe(200);
  expect((await view(ops, firstId)).status).toBe(200);
  // The actor and first-file buckets each have two hits. A different file
  // exercises only the former and its own fresh item bucket.
  await database.db.execute(sql`
    UPDATE rate_limits SET hits = array_fill(clock_timestamp(), ARRAY[300])
    WHERE cardinality(hits) = 2
  `);
  expect((await view(ops, nextId)).status).toBe(429);
  expect((await view(otherOps, nextId)).status).toBe(200);
});

it('passes a byte limit and signal to the blob reader and rejects contradictory bytes', async () => {
  const blob = new BoundedTestBlob();
  const app = createTestApp(database.db, { ports: { blob } });
  const person = await signedIn('expert', app);
  const data = await requested(person);
  await blob.simulateUpload(data.url, data.headers, new Uint8Array(4));
  const get = vi.spyOn(blob, 'get');

  expect((await confirm(person, data.fileId)).error?.data.reason).toBe('upload_mismatch');
  expect(get.mock.calls).toEqual([
    [(await fileRow(data.fileId)).storageKey, { maxBytes: 4, signal: expect.any(AbortSignal) }],
  ]);
  expect((await fileRow(data.fileId)).checkedAt).toBeNull();
});

it('issues a CV link for the checked copy and scopes generic and specialized views', async () => {
  const expert = await signedIn('expert');
  const ops = await signedIn('ops');
  const blob = target.deps.ports.blob;
  const upload = await requested(expert, { contentType: 'text/plain', bytes: 8 });
  const staging = (await fileRow(upload.fileId)).storageKey;
  await blob.simulateUpload(upload.url, upload.headers, Buffer.from('My CV A.'));
  const originalPut = blob.put.bind(blob);
  vi.spyOn(blob, 'put').mockImplementationOnce(async (key, body, type, signal) => {
    // Replace staging after validation and before the final write.
    await originalPut(staging, new Uint8Array(8), 'text/plain');
    await originalPut(key, body, type, signal);
  });
  expect((await confirm(expert, upload.fileId)).status).toBe(200);
  const final = await fileRow(upload.fileId);
  await blob.put(staging, Buffer.from('My CV B.'), 'text/plain');
  expect((await confirm(expert, upload.fileId)).status).toBe(200);
  expect((await fileRow(upload.fileId)).storageKey).toBe(final.storageKey);
  expect(
    await blob.get(final.storageKey, { maxBytes: 8, signal: new AbortController().signal }),
  ).toEqual(new Uint8Array(Buffer.from('My CV A.')));

  for (const user of [expert, ops]) expect((await view(user, upload.fileId)).status).toBe(404);
  const cv = (user: Person) =>
    user.browser.mutate<{ url: string }>(user.role, 'files.viewCvOriginal', {
      fileId: upload.fileId,
    });
  expect((await cv(expert)).data?.url).toContain(final.storageKey);
  expect((await cv(ops)).status).toBe(404);
  expect(
    (await expert.browser.mutate('expert', 'experts.attachCv', { fileId: upload.fileId })).data,
  ).toEqual({ status: 'attached', fileId: upload.fileId, parseId: null });
  expect((await cv(ops)).data?.url).toContain(final.storageKey);
  expect(
    (await fileEvents(upload.fileId))
      .filter(({ type }) => type === 'file.viewed')
      .map(({ payload }) => payload),
  ).toEqual([
    { fileId: upload.fileId, purpose: 'self_service' },
    { fileId: upload.fileId, purpose: 'cv_original' },
  ]);
});

it('never links a legacy CV, identity evidence, a contract or video through the generic route', async () => {
  const expert = await signedIn('expert');
  const ops = await signedIn('ops');
  const created = new Date();
  for (const kind of ['cv', 'identity_document', 'contract', 'video'] as const) {
    const id = newId();
    await database.db.insert(files).values({
      id,
      kind,
      ownerUserId: expert.id,
      storageKey: `legacy/${id}`,
      contentType: PDF,
      sizeBytes: 4,
      uploadedAt: created,
    });
    for (const user of [expert, ops]) expect((await view(user, id)).status).toBe(404);
    expect(
      (await expert.browser.mutate('expert', 'files.viewCvOriginal', { fileId: id })).status,
    ).toBe(404);
    expect((await fileEvents(id)).filter(({ type }) => type === 'file.viewed')).toEqual([]);
  }
});

function serviceContext(db: Db, user: Person) {
  return {
    ...target.deps,
    db,
    user,
    requestId: newId(),
    site: user.role,
    wrongSite: false,
    http: { ip: '127.0.0.1', token: null, userAgent: null, setToken: vi.fn() },
  };
}

async function stagedText(person: Person) {
  const upload = await requested(person, { contentType: 'text/plain', bytes: 4 });
  const key = (await fileRow(upload.fileId)).storageKey;
  await target.deps.ports.blob.simulateUpload(upload.url, upload.headers, Buffer.from('a cv'));
  return { fileId: upload.fileId, key };
}

it('keeps staging until grant expiry plus the completion bound, then retires abandoned uploads and retries deletion', async () => {
  const person = await signedIn('expert');
  const { fileId, key } = await stagedText(person);
  const db = database.db;
  const blob = target.deps.ports.blob;
  const sweep = () =>
    cleanUpUploads(db, blob, {
      limit: 100,
      signal: new AbortController().signal,
    });
  const schedule = (delay: number) =>
    db
      .update(uploadObjects)
      .set({ nextCleanupAt: sql`clock_timestamp() + make_interval(secs => ${delay})` })
      .where(eq(uploadObjects.storageKey, key));

  await schedule(-10);
  await sweep();
  expect(await blob.head(key)).toBeDefined();
  expect((await fileRow(fileId)).deletedAt).toBeNull();
  await blob.put(key, Buffer.from('late'), 'text/plain');
  await schedule(-901);
  const remove = vi
    .spyOn(blob, 'delete')
    .mockRejectedValueOnce(new Error('private backend detail'));
  await expect(sweep()).rejects.toThrow(/^Upload cleanup did not finish its batch$/);
  expect((await fileRow(fileId)).deletedAt).toBeInstanceOf(Date);
  expect(await blob.head(key)).toBeDefined();
  await schedule(-1);
  await sweep();
  expect(await blob.head(key)).toBeUndefined();
  expect((await fileRow(fileId)).purgedAt).toBeInstanceOf(Date);
  remove.mockRestore();
});

it('waits for a full grant lifetime after expiry and probes staging exactly four more times, then finishes', async () => {
  const person = await signedIn('expert');
  const { fileId, key } = await stagedText(person);
  const { db } = database;
  const blob = target.deps.ports.blob;
  const remove = vi.spyOn(blob, 'delete');
  const sweep = () =>
    cleanUpUploads(db, blob, {
      limit: 100,
      signal: new AbortController().signal,
    });
  const schedule = (secondsAgo: number) =>
    db
      .update(uploadObjects)
      .set({ nextCleanupAt: sql`clock_timestamp() - make_interval(secs => ${secondsAgo})` })
      .where(eq(uploadObjects.storageKey, key));

  await schedule(60);
  await sweep();
  expect((await fileRow(fileId)).deletedAt).toBeNull();
  expect(await blob.head(key)).toBeDefined();

  await schedule(901);
  await sweep();
  expect((await fileRow(fileId)).purgedAt).toBeInstanceOf(Date);
  expect(await blob.head(key)).toBeUndefined();
  for (const delay of [60, 300, 1800, 3600]) {
    const [pending] = await db
      .select()
      .from(uploadObjects)
      .where(eq(uploadObjects.storageKey, key));
    expect(pending?.nextCleanupAt?.getTime()).toBeGreaterThan(Date.now() + (delay - 2) * 1000);
    await blob.put(key, Buffer.from('late'), 'text/plain');
    await schedule(1);
    await sweep();
    expect(await blob.head(key)).toBeUndefined();
  }
  const [finished] = await db.select().from(uploadObjects).where(eq(uploadObjects.storageKey, key));
  expect(finished?.nextCleanupAt).toBeNull();
  await blob.put(key, Buffer.from('after the last probe'), 'text/plain');
  await sweep();
  expect(remove.mock.calls.filter(([removed]) => removed === key)).toHaveLength(5);
});

it('waits for the erasure user lock and routes an attached CV to just one cleanup owner', async () => {
  const person = await signedIn('expert');
  const { fileId, key: staging } = await stagedText(person);
  expect((await confirm(person, fileId)).status).toBe(200);
  expect((await person.browser.mutate('expert', 'experts.attachCv', { fileId })).data).toEqual({
    status: 'attached',
    fileId,
    parseId: null,
  });
  const final = (await fileRow(fileId)).storageKey;
  const blob = target.deps.ports.blob;
  const remove = vi.spyOn(blob, 'delete');
  const sweep = (db: Db) =>
    cleanUpUploads(db, blob, {
      limit: 100,
      signal: new AbortController().signal,
    });
  // Make the old staging reservation due independently of whether erasure has committed.
  await database.db
    .update(uploadObjects)
    .set({ nextCleanupAt: new Date(0) })
    .where(eq(uploadObjects.storageKey, staging));
  const erase = (db: Db) =>
    db.transaction((tx) => eraseExpertPersonalData(tx, person.id, { actorUserId: null }));
  const [erasure] = await lockRace(database, {
    first: erase,
    pauseAfter: userForUpdate,
    inspectFirst: async () => {
      expect(remove.mock.calls.filter(([key]) => key === staging)).toEqual([]);
    },
    second: sweep,
    waitsOn: userForUpdate,
  });
  expect(erasure).toMatchObject({ storageKeys: [], fakePdfKeys: [] });
  await sweep(database.db);
  await erase(database.db);
  await sweep(database.db);
  expect(await blob.head(staging)).toBeUndefined();
  expect(await blob.head(final)).toBeUndefined();
  expect(remove.mock.calls.filter(([key]) => key === final || key === staging).sort()).toEqual(
    [final, staging].sort().map((key) => [key, expect.any(AbortSignal)]),
  );
  expect(
    await database.db
      .select()
      .from(events)
      .where(and(eq(events.expertId, person.id), eq(events.type, 'user.erased'))),
  ).toHaveLength(1);
});

it('retries a fenced final copy after a late PUT following erasure', async () => {
  const person = await signedIn('expert');
  const { fileId, key } = await stagedText(person);
  const db = database.db;
  const blob = target.deps.ports.blob;
  const started = latch();
  const resume = latch();
  const originalPut = blob.put.bind(blob);
  let candidate: string | undefined;
  const put = vi.spyOn(blob, 'put').mockImplementationOnce(async (objectKey, body, mediaType) => {
    candidate = objectKey;
    started.resolve();
    await resume.promise;
    await originalPut(objectKey, body, mediaType);
  });

  const confirmPending = confirmUpload(serviceContext(db, person), person, fileId);
  void confirmPending.catch(() => undefined);
  try {
    await Promise.race([started.promise, confirmPending]);
    if (candidate === undefined) throw new Error('Missing final candidate');
    const final = candidate;
    const [copy] = await db.select().from(uploadObjects).where(eq(uploadObjects.storageKey, final));
    expect(copy).toMatchObject({ fileId, kind: 'candidate', writeStartedAt: expect.any(Date) });
    await db.transaction((tx) => eraseExpertPersonalData(tx, person.id, { actorUserId: null }));
    const schedule = () =>
      db
        .update(uploadObjects)
        .set({ nextCleanupAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(uploadObjects.storageKey, final));
    const sweep = () =>
      cleanUpUploads(db, blob, {
        limit: 100,
        signal: new AbortController().signal,
      });

    await schedule();
    await sweep();
    expect(await blob.head(final)).toBeUndefined();
    resume.resolve();
    await expect(confirmPending).rejects.toMatchObject({ reason: 'file_not_found' });
    expect(await blob.head(final)).toBeDefined();
    await schedule();
    await sweep();
    expect(await blob.head(final)).toBeUndefined();
    expect(await fileRow(fileId)).toMatchObject({ storageKey: key, checkedAt: null });
    const [finished] = await db
      .select()
      .from(uploadObjects)
      .where(eq(uploadObjects.storageKey, final));
    expect(finished).toMatchObject({ writeSettledAt: expect.any(Date), nextCleanupAt: null });
  } finally {
    resume.resolve();
    put.mockRestore();
    await confirmPending.catch(() => undefined);
  }
});

it('rechecks an ambiguous candidate that settles during the final absence check', async () => {
  const person = await signedIn('expert');
  const { fileId } = await stagedText(person);
  const { db } = database;
  const blob = target.deps.ports.blob;
  vi.spyOn(blob, 'put').mockRejectedValueOnce(new Error('Lost write reply'));
  await expect(confirmUpload(serviceContext(db, person), person, fileId)).rejects.toMatchObject({
    reason: 'upload_unavailable',
  });
  const [candidate] = await db
    .select()
    .from(uploadObjects)
    .where(and(eq(uploadObjects.fileId, fileId), eq(uploadObjects.kind, 'candidate')));
  if (candidate === undefined) throw new Error('Missing candidate');
  const match = eq(uploadObjects.storageKey, candidate.storageKey);
  await db
    .update(uploadObjects)
    .set({ cleanupAttempts: 4, nextCleanupAt: new Date(0) })
    .where(match);
  const head = blob.head.bind(blob);
  vi.spyOn(blob, 'head').mockImplementationOnce(async (key, signal) => {
    const absent = await head(key, signal);
    await blob.put(key, Buffer.from('late'), 'text/plain');
    await db.update(uploadObjects).set({ writeSettledAt: new Date() }).where(match);
    return absent;
  });
  const sweep = () =>
    cleanUpUploads(db, blob, { limit: 100, signal: new AbortController().signal });
  await sweep();
  const [scheduled] = await db.select().from(uploadObjects).where(match);
  expect(scheduled?.nextCleanupAt).toBeInstanceOf(Date);
  await sweep();
  expect(await head(candidate.storageKey)).toBeUndefined();
  const [finished] = await db.select().from(uploadObjects).where(match);
  expect(finished).toMatchObject({ nextCleanupAt: null, cleanupAttempts: 6 });
});

it.each(['rejected', 'unknown'] as const)(
  'finishes an unpublished candidate with a %s PUT result',
  async (outcome) => {
    const person = await signedIn('expert');
    const { fileId } = await stagedText(person);
    const { db } = database;
    const blob = target.deps.ports.blob;
    const failure =
      outcome === 'rejected' ? new BlobPutRejectedError() : new Error('lost write reply');
    vi.spyOn(blob, 'put').mockRejectedValueOnce(failure);
    await expect(confirmUpload(serviceContext(db, person), person, fileId)).rejects.toMatchObject({
      reason: 'upload_unavailable',
    });
    const candidates = () =>
      db
        .select()
        .from(uploadObjects)
        .where(and(eq(uploadObjects.fileId, fileId), eq(uploadObjects.kind, 'candidate')));
    const [candidate] = await candidates();
    expect(candidate?.writeStartedAt).toBeInstanceOf(Date);
    expect(candidate?.writeSettledAt).toEqual(outcome === 'rejected' ? expect.any(Date) : null);
    if (candidate === undefined) throw new Error('Missing candidate');
    const attempts = outcome === 'rejected' ? 1 : 5;
    for (let step = 0; step < attempts; step++) {
      if (outcome === 'unknown' && step === attempts - 1)
        await blob.put(candidate.storageKey, Buffer.from('late'), 'text/plain');
      await db
        .update(uploadObjects)
        .set({ nextCleanupAt: new Date(0) })
        .where(eq(uploadObjects.storageKey, candidate.storageKey));
      await cleanUpUploads(db, blob, { limit: 100, signal: new AbortController().signal });
      const [current] = await candidates();
      expect(current?.cleanupAttempts).toBe(step + 1);
      expect(current?.nextCleanupAt).toEqual(step + 1 === attempts ? null : expect.any(Date));
    }
    expect(await blob.head(candidate.storageKey)).toBeUndefined();
  },
);

it.each(['before', 'after'] as const)(
  'serializes erasure %s confirmation publication',
  async (when) => {
    const person = await signedIn('expert');
    const { fileId } = await stagedText(person);
    const { erasure, result } = await raceErasure(
      database,
      when,
      person.id,
      async (db) => {
        const operation = confirmUpload(serviceContext(db, person), person, fileId);
        if (when === 'before') {
          await expect(operation).rejects.toMatchObject({ reason: 'file_not_found' });
          return 'refused';
        }
        await operation;
        return 'published';
      },
      { skipMatches: 2 },
    );
    expect(result).toBe(when === 'after' ? 'published' : 'refused');
    expect(erasure.storageKeys).toEqual([]);
    const file = await fileRow(fileId);
    expect(file).toMatchObject({
      deletedAt: expect.any(Date),
      checkedAt: when === 'after' ? expect.any(Date) : null,
    });
    if (when === 'after') {
      await cleanUpUploads(database.db, target.deps.ports.blob, {
        limit: 100,
        signal: new AbortController().signal,
      });
      expect(await target.deps.ports.blob.head(file.storageKey)).toBeUndefined();
      expect((await fileRow(fileId)).purgedAt).toBeInstanceOf(Date);
    }
  },
);

it.each(['before', 'after'] as const)('serializes confirmation %s attachment', async (when) => {
  const person = await signedIn('expert');
  const { fileId } = await stagedText(person);
  const finalize = (db: Db) => confirmUpload(serviceContext(db, person), person, fileId);
  const attach = (db: Db) => target.deps.seams.cv.attachCv(db, { expertId: person.id, fileId });
  if (when === 'before') {
    const [, result] = await lockRace(database, {
      first: finalize,
      second: attach,
      pauseAfter: userForUpdate,
      skipMatches: 2,
      userId: person.id,
      waitsOn: userForUpdate,
    });
    expect(result).toEqual({ status: 'attached', fileId, parseId: null });
  } else {
    const [result] = await lockRace(database, {
      first: attach,
      second: finalize,
      pauseAfter: userForUpdate,
      userId: person.id,
      waitsOn: userForUpdate,
    });
    expect(result).toEqual({ status: 'refused', reason: 'file_not_ready' });
  }
  expect((await fileRow(fileId)).checkedAt).toBeInstanceOf(Date);
});

it.each(['before', 'after'] as const)('serializes confirmation %s submission', async (when) => {
  const person = await signedIn('expert');
  const ops = await signedIn('ops');
  const { fileId } = await stagedText(person);
  const db = database.db;
  // Older clients could leave a profile pointing at a pending file.
  await db
    .update(expertProfiles)
    .set({ cvFileId: fileId })
    .where(eq(expertProfiles.userId, person.id));
  const jobId = newId();
  const applicationId = newId();
  await db
    .insert(jobs)
    .values({ id: jobId, title: 'Role', description: 'Listing', createdBy: ops.id });
  await db.insert(applications).values({ id: applicationId, jobId, expertId: person.id });
  const submit = (activeDb: Db) =>
    activeDb.transaction(async (tx) => {
      await tx.select().from(users).where(eq(users.id, person.id)).for('no key update');
      await tx
        .select()
        .from(expertProfiles)
        .where(eq(expertProfiles.userId, person.id))
        .for('key share');
      await tx
        .update(applications)
        .set({ submittedAt: new Date(), status: 'submitted' })
        .where(eq(applications.id, applicationId));
    });
  const finalize = (activeDb: Db) =>
    confirmUpload(serviceContext(activeDb, person), person, fileId);
  if (when === 'before') {
    await lockRace(database, {
      first: finalize,
      second: submit,
      pauseAfter: userForUpdate,
      skipMatches: 2,
      userId: person.id,
      waitsOn: /select .* from "users" .* for no key update$/i,
    });
  } else {
    await lockRace(database, {
      first: submit,
      second: finalize,
      pauseAfter: /select .* from "users" .* for no key update$/i,
      userId: person.id,
      waitsOn: userForUpdate,
    });
  }

  expect(await getApplicationCv(db, applicationId)).toMatchObject(
    when === 'before' ? { state: 'available', fileId } : { state: 'no_cv', fileId: null },
  );
  const read = (actor: Person) =>
    actor.browser.mutate<{ url: string }>(actor.role, 'files.viewApplicationCv', { applicationId });
  expect((await read(person)).status).toBe(403);
  expect((await read(ops)).status).toBe(when === 'before' ? 200 : 404);
  expect(
    (await fileEvents(fileId))
      .filter(({ type }) => type === 'file.viewed')
      .map(({ payload }) => payload),
  ).toEqual(when === 'before' ? [{ fileId, purpose: 'application_review' }] : []);
});

describe('an expert whose account changes', () => {
  type State = 'blocked' | 'suspended' | 'deactivated' | 'erased';
  type Route = 'requestUpload' | 'confirmUpload' | 'createViewUrl' | 'viewCvOriginal';
  const ROUTES = ['requestUpload', 'confirmUpload', 'createViewUrl', 'viewCvOriginal'] as const;
  const STATES = ['blocked', 'suspended', 'deactivated', 'erased'] as const;

  const setPool = (db: Db, expertId: string, poolStatus: 'active' | 'paused' | 'blocked') =>
    db.transaction(async (tx) => {
      await lockExpertForPersonalData(tx, expertId);
      await tx
        .update(expertProfiles)
        .set({ poolStatus })
        .where(eq(expertProfiles.userId, expertId));
    });

  /** Like every writer that can change an account, this locks the user first. */
  const changeTo = (state: State, expertId: string) => async (db: Db) => {
    if (state === 'blocked') return setPool(db, expertId, state);
    await db.transaction(async (tx) => {
      if (state === 'erased') {
        await eraseExpertPersonalData(tx, expertId, { actorUserId: null });
      } else {
        await lockExpertForPersonalData(tx, expertId);
        await tx.update(users).set({ status: state }).where(eq(users.id, expertId));
      }
    });
  };

  async function confirmedCv(person: Person): Promise<string> {
    const { fileId } = await stagedText(person);
    expect((await confirm(person, fileId)).status).toBe(200);
    return fileId;
  }

  const viewCv = (person: Person, fileId: string) =>
    person.browser.mutate<{ url: string }>(person.role, 'files.viewCvOriginal', { fileId });

  /** Saves what the route needs. Then each call uses the route over HTTP. */
  async function prepare(route: Route, person: Person) {
    switch (route) {
      case 'requestUpload':
        return (caller: Person) => request(caller);
      case 'confirmUpload': {
        const { fileId } = await stagedText(person);
        return (caller: Person) => confirm(caller, fileId);
      }
      case 'createViewUrl': {
        const fileId = await uploaded(person);
        return (caller: Person) => view(caller, fileId);
      }
      case 'viewCvOriginal': {
        const fileId = await confirmedCv(person);
        return (caller: Person) => viewCv(caller, fileId);
      }
    }
  }

  async function saved(expertId: string) {
    const { db } = database;
    const ownFiles = db.select({ id: files.id }).from(files).where(eq(files.ownerUserId, expertId));
    return {
      files: await db.select().from(files).where(eq(files.ownerUserId, expertId)).orderBy(files.id),
      uploads: await db
        .select()
        .from(uploadObjects)
        .where(inArray(uploadObjects.fileId, ownFiles))
        .orderBy(uploadObjects.storageKey),
      events: await db
        .select()
        .from(events)
        .where(and(eq(events.expertId, expertId), like(events.type, 'file.%')))
        .orderBy(events.id),
    };
  }

  async function rateHits(): Promise<number> {
    const rows = await database.db.select({ hits: rateLimits.hits }).from(rateLimits);
    return rows.reduce((total, { hits }) => total + hits.length, 0);
  }

  function expectRefused(result: Awaited<ReturnType<typeof confirm>>) {
    expect(result).toMatchObject({
      status: 404,
      error: { message: 'This file does not exist.', data: { reason: 'file_not_found' } },
    });
    expect(result.data).toBeUndefined();
    expect(result.raw).not.toMatch(/:\/\/|staging\/|final\//);
  }

  it.each(ROUTES)('%s refuses a blocked expert and saves nothing else', async (route) => {
    const expert = await signedIn('expert');
    const call = await prepare(route, expert);
    await setPool(database.db, expert.id, 'blocked');
    const [before, hits] = [await saved(expert.id), await rateHits()];

    expectRefused(await call(expert));
    expect(await saved(expert.id)).toEqual(before);
    // The links are signed and counted before the last check, but never returned.
    const counted = { requestUpload: 1, confirmUpload: 0, createViewUrl: 2, viewCvOriginal: 2 };
    expect((await rateHits()) - hits).toBe(counted[route]);

    await setPool(database.db, expert.id, 'active');
    expect((await call(expert)).status).toBe(200);
  });

  it('confirmUpload refuses a blocked expert even if it is already confirmed', async () => {
    const expert = await signedIn('expert');
    const fileId = await confirmedCv(expert);
    await setPool(database.db, expert.id, 'blocked');
    const before = await saved(expert.id);
    expectRefused(await confirm(expert, fileId));
    expect(await saved(expert.id)).toEqual(before);
  });

  it.each(ROUTES)('%s still works for a paused expert', async (route) => {
    const expert = await signedIn('expert');
    const call = await prepare(route, expert);
    await setPool(database.db, expert.id, 'paused');
    expect((await call(expert)).status).toBe(200);
  });

  it.each(
    ROUTES.flatMap((route) =>
      (['suspended', 'deactivated', 'erased'] as const).map((to) => ({ route, to })),
    ),
  )('$route is refused by the session once they are $to', async ({ route, to }) => {
    const expert = await signedIn('expert');
    const call = await prepare(route, expert);
    await changeTo(to, expert.id)(database.db);
    const before = await saved(expert.id);
    const refused = await call(expert);
    expect(refused.status).toBe(401);
    expect(refused.data).toBeUndefined();
    expect(await saved(expert.id)).toEqual(before);
  });

  it('ops can still use every route, and open a blocked expert’s files', async () => {
    const ops = await signedIn('ops');
    const expert = await signedIn('expert');
    const documentId = await uploaded(expert);
    const cvId = await confirmedCv(expert);
    expect(
      (await expert.browser.mutate('expert', 'experts.attachCv', { fileId: cvId })).data,
    ).toMatchObject({ status: 'attached' });
    await setPool(database.db, expert.id, 'blocked');

    // This requests and confirms one of their own documents.
    const own = await uploaded(ops);
    expect((await view(ops, own)).status).toBe(200);
    expect((await view(ops, documentId)).data?.url).toContain('ttl=60');
    expect((await viewCv(ops, cvId)).data?.url).toContain('ttl=60');
  });

  it.each(
    (['requestUpload', 'createViewUrl', 'viewCvOriginal'] as const).flatMap((route) =>
      STATES.flatMap((to) =>
        (['change', 'route'] as const).map((winner) => ({ route, to, winner })),
      ),
    ),
  )(
    '$route is decided by its last check: $to, when the $winner locks first',
    async ({ route, to, winner }) => {
      const expert = await signedIn('expert');
      const call = await prepare(route, expert);
      const before = await saved(expert.id);
      const { blob } = target.deps.ports;
      const use = (db: Db) =>
        withTestReplica(db, expert.browser, (browser) => call({ ...expert, browser }), { blob });
      const change = changeTo(to, expert.id);
      const type = route === 'requestUpload' ? 'file.upload_requested' : 'file.viewed';
      const count = (rows: { type: string }[]) => rows.filter((row) => row.type === type).length;

      if (winner === 'route') {
        const [result] = await lockRace(database, {
          first: use,
          pauseAfter: userForUpdate,
          userId: expert.id,
          second: change,
          waitsOn: userForUpdate,
        });
        expect(result.status).toBe(200);
        expect(result.raw).toContain('://');
        if (to !== 'erased') {
          expect(count((await saved(expert.id)).events)).toBe(count(before.events) + 1);
        }
        return;
      }
      const [, result] = await lockRace(database, {
        first: change,
        second: use,
        waitsOn: userForUpdate,
      });
      expectRefused(result);
      const after = await saved(expert.id);
      expect(after.files).toHaveLength(before.files.length);
      expect(count(after.events)).toBe(count(before.events));
      if (to !== 'erased') expect(after).toEqual(before);
    },
  );

  describe('while confirming an upload', () => {
    const CHECKS = ['first', 'copy', 'publish'] as const;

    /** What's left once this many of the three checks have passed. */
    async function expectLeft(
      expertId: string,
      fileId: string,
      passed: number,
      before: Awaited<ReturnType<typeof saved>>,
      hitsBefore: number,
    ) {
      const after = await saved(expertId);
      const candidates = after.uploads.filter(({ kind }) => kind === 'candidate');
      expect((await rateHits()) - hitsBefore).toBe(passed === 0 ? 0 : 2);
      if (passed === 0) {
        expect(after).toEqual(before);
        return undefined;
      }
      expect(candidates).toHaveLength(1);
      const [candidate] = candidates;
      if (candidate === undefined) throw new Error('Missing candidate');
      const copy = await target.deps.ports.blob.head(candidate.storageKey);
      if (passed === 3) {
        expect(await fileRow(fileId)).toMatchObject({
          storageKey: candidate.storageKey,
          checkedAt: expect.any(Date),
        });
        expect(copy).toBeDefined();
        return candidate;
      }
      expect(after.files).toEqual(before.files);
      expect(after.events).toEqual(before.events);
      expect(after.uploads.filter(({ kind }) => kind !== 'candidate')).toEqual(before.uploads);
      expect(candidate).toMatchObject({
        fileId,
        nextCleanupAt: expect.any(Date),
        writeStartedAt: passed === 2 ? expect.any(Date) : null,
        writeSettledAt: passed === 2 ? expect.any(Date) : null,
      });
      if (passed === 2) expect(copy).toBeDefined();
      else expect(copy).toBeUndefined();
      return candidate;
    }

    async function expectCleanedUp(storageKey: string, fileId: string, expertId: string) {
      const { blob } = target.deps.ports;
      const before = await saved(expertId);
      await database.db
        .update(uploadObjects)
        .set({ nextCleanupAt: new Date(0) })
        .where(eq(uploadObjects.storageKey, storageKey));
      await cleanUpUploads(database.db, blob, {
        limit: 100,
        signal: new AbortController().signal,
      });
      expect(await blob.head(storageKey)).toBeUndefined();
      const [finished] = await database.db
        .select()
        .from(uploadObjects)
        .where(eq(uploadObjects.storageKey, storageKey));
      expect(finished?.nextCleanupAt).toBeNull();
      expect(await fileRow(fileId)).toMatchObject({ uploadedAt: null, checkedAt: null });
      expect((await saved(expertId)).files).toEqual(before.files);
      expect((await saved(expertId)).events).toEqual(before.events);
    }

    it.each(
      CHECKS.flatMap((check, index) =>
        STATES.flatMap((to) =>
          (['change', 'confirm'] as const).map((winner) => ({ check, index, to, winner })),
        ),
      ),
    )(
      'the $check check decides: $to, when the $winner locks first',
      async ({ check, index, to, winner }) => {
        const expert = await signedIn('expert');
        const { fileId } = await stagedText(expert);
        const [before, hits] = [await saved(expert.id), await rateHits()];
        const { blob } = target.deps.ports;
        const use = (db: Db) =>
          withTestReplica(
            db,
            expert.browser,
            (browser) => confirm({ ...expert, browser }, fileId),
            { blob },
          );
        const change = changeTo(to, expert.id);

        let result: Awaited<ReturnType<typeof confirm>>;
        if (winner === 'confirm') {
          [result] = await lockRace(database, {
            first: use,
            pauseAfter: userForUpdate,
            skipMatches: index,
            userId: expert.id,
            second: change,
            waitsOn: userForUpdate,
          });
        } else if (check === 'first') {
          [, result] = await lockRace(database, {
            first: change,
            second: use,
            waitsOn: userForUpdate,
          });
        } else {
          // Let the earlier checks finish, then change the account before this one.
          const reached = latch();
          [, result] = await lockRace(database, {
            first: async (db) => {
              await reached.promise;
              return change(db);
            },
            second: async (db, firstPaused) => {
              const wait = async () => {
                reached.resolve();
                await firstPaused;
              };
              const [get, put] = [blob.get.bind(blob), blob.put.bind(blob)];
              const spy =
                check === 'copy'
                  ? vi.spyOn(blob, 'get').mockImplementationOnce(async (...args) => {
                      await wait();
                      return get(...args);
                    })
                  : vi.spyOn(blob, 'put').mockImplementationOnce(async (...args) => {
                      await put(...args);
                      await wait();
                    });
              try {
                return await use(db);
              } finally {
                reached.resolve();
                spy.mockRestore();
              }
            },
            startSecondEarly: true,
            waitsOn: userForUpdate,
          });
        }

        // If confirming wins a check, the next check sees the change.
        const passed = winner === 'change' ? index : index + 1;
        if (passed === 3) expect(result.status).toBe(200);
        else expectRefused(result);
        // Erasure also changes these rows itself. Its own tests cover that.
        if (to === 'erased') {
          const { events: recorded } = await saved(expert.id);
          const published = recorded.filter(({ type }) => type === 'file.uploaded');
          if (passed < 3) {
            expect(published).toEqual([]);
            expect((await fileRow(fileId)).checkedAt).toBeNull();
          }
          return;
        }
        const left = await expectLeft(expert.id, fileId, passed, before, hits);
        if (left !== undefined && passed < 3) {
          await expectCleanedUp(left.storageKey, fileId, expert.id);
        }
      },
    );

    it.each(['rejected', 'unknown'] as const)(
      'a block during a write with a %s result is refused, and its copy is cleaned up',
      async (outcome) => {
        const expert = await signedIn('expert');
        const { fileId } = await stagedText(expert);
        const before = await saved(expert.id);
        const { blob } = target.deps.ports;
        vi.spyOn(blob, 'put').mockImplementationOnce(async () => {
          await setPool(database.db, expert.id, 'blocked');
          throw outcome === 'rejected' ? new BlobPutRejectedError() : new Error('lost write reply');
        });
        expectRefused(await confirm(expert, fileId));

        const after = await saved(expert.id);
        expect(after.files).toEqual(before.files);
        expect(after.events).toEqual(before.events);
        const candidate = after.uploads.find(({ kind }) => kind === 'candidate');
        if (candidate === undefined) throw new Error('Missing candidate');
        expect(candidate.writeStartedAt).toBeInstanceOf(Date);
        expect(candidate.writeSettledAt).toEqual(outcome === 'rejected' ? expect.any(Date) : null);

        // The first cleanup deletes any copy. An unknown write can still arrive
        // later, so it's checked four more times.
        const attempts = outcome === 'rejected' ? 1 : 5;
        const match = eq(uploadObjects.storageKey, candidate.storageKey);
        for (let step = 1; step <= attempts; step += 1) {
          if (outcome === 'unknown' && step === attempts) {
            await blob.put(candidate.storageKey, Buffer.from('late'), 'text/plain');
          }
          await database.db
            .update(uploadObjects)
            .set({ nextCleanupAt: new Date(0) })
            .where(match);
          await cleanUpUploads(database.db, blob, {
            limit: 100,
            signal: new AbortController().signal,
          });
        }
        expect(await blob.head(candidate.storageKey)).toBeUndefined();
        const [finished] = await database.db.select().from(uploadObjects).where(match);
        expect(finished?.nextCleanupAt).toBeNull();
        expect((await saved(expert.id)).files).toEqual(before.files);
      },
    );

    it('a block while the upload is read hides what storage said about it', async () => {
      const expert = await signedIn('expert');
      const { fileId } = await stagedText(expert);
      vi.spyOn(target.deps.ports.blob, 'head').mockImplementationOnce(async () => {
        await setPool(database.db, expert.id, 'blocked');
        return undefined;
      });
      expectRefused(await confirm(expert, fileId));
      expect(await fileRow(fileId)).toMatchObject({ uploadedAt: null, checkedAt: null });
    });
  });
});

it('persists the first observation of a committed legacy tombstone before waiting out its grant', async () => {
  const person = await signedIn('expert');
  const db = database.db;
  const blob = target.deps.ports.blob;
  const fileId = newId();
  const key = `cv/${person.id}/${fileId}`;
  await db.insert(files).values({
    id: fileId,
    kind: 'cv',
    ownerUserId: person.id,
    storageKey: key,
    sizeBytes: 4,
    contentType: 'text/plain',
  });
  await db
    .update(files)
    .set({ deletedAt: new Date(0) })
    .where(eq(files.id, fileId));
  await db
    .insert(uploadObjects)
    .values({ fileId, storageKey: key, kind: 'legacy_staging', nextCleanupAt: new Date(0) });
  await blob.put(key, Buffer.from('late'), 'text/plain');
  const sweep = () =>
    cleanUpUploads(db, blob, {
      limit: 100,
      signal: new AbortController().signal,
    });
  await sweep();
  await sweep();
  expect(await blob.head(key)).toBeDefined();
  const [waiting] = await db.select().from(uploadObjects).where(eq(uploadObjects.storageKey, key));
  expect(waiting?.cleanupToken).not.toBeNull();
  expect(waiting?.nextCleanupAt?.getTime()).toBeGreaterThan(Date.now() + 900_000);

  const due = () =>
    db
      .update(uploadObjects)
      .set({ nextCleanupAt: new Date(0) })
      .where(eq(uploadObjects.storageKey, key));
  await due();
  await sweep();
  expect(await blob.head(key)).toBeUndefined();
  for (const delay of [60, 300, 1800, 3600]) {
    const [pending] = await db
      .select()
      .from(uploadObjects)
      .where(eq(uploadObjects.storageKey, key));
    expect(pending?.nextCleanupAt?.getTime()).toBeGreaterThan(Date.now() + (delay - 2) * 1000);
    if (delay === 3600) await blob.put(key, Buffer.from('old link completed late'), 'text/plain');
    await due();
    await sweep();
  }
  expect(await blob.head(key)).toBeUndefined();
  const [finished] = await db.select().from(uploadObjects).where(eq(uploadObjects.storageKey, key));
  expect(finished).toMatchObject({ nextCleanupAt: null, cleanupAttempts: 5 });
});

it('returns a fixed reason and message for a password-protected PDF', async () => {
  const person = await signedIn('expert');
  const pdf = Buffer.from(
    smallPdf().toString().replace('/Root 1 0 R', '/Root 1 0 R /Encrypt 4 0 R'),
  );
  const data = await requested(person, { contentType: PDF, bytes: pdf.length });
  await target.deps.ports.blob.simulateUpload(data.url, data.headers, pdf);
  const result = await confirm(person, data.fileId);
  expect(result.status).toBe(412);
  expect(result.error).toMatchObject({
    message: 'This PDF is password-protected. Upload a copy without a password.',
    data: { reason: 'upload_pdf_encrypted' },
  });
  expect((await fileRow(data.fileId)).checkedAt).toBeNull();
});

it('keeps bounded-storage errors and private keys out of the HTTP response and logs', async () => {
  const blob = new BoundedTestBlob();
  const output: string[] = [];
  const app = createTestApp(database.db, {
    ports: { blob },
    log: pino({ level: 'info' }, { write: (message) => output.push(message) }),
  });
  const expert = await signedIn('expert', app);
  const upload = await requested(expert, { contentType: 'text/plain', bytes: 4 });
  const staging = (await fileRow(upload.fileId)).storageKey;
  await blob.simulateUpload(upload.url, upload.headers, Buffer.from('a cv'));
  const canary = 'private error from the storage adapter';
  vi.spyOn(blob, 'get').mockRejectedValueOnce(new Error(`${canary}: ${staging}`));
  const result = await confirm(expert, upload.fileId);
  expect(result.status).toBe(503);
  expect(result.error?.data.reason).toBe('upload_unavailable');
  for (const text of [result.raw, output.join('')]) {
    expect(text).not.toContain(canary);
    expect(text).not.toContain(staging);
    expect(text).not.toContain(upload.url);
  }
});

it('cleans a settled competing final copy in one pass and keeps the winning copy', async () => {
  const person = await signedIn('expert');
  const { fileId } = await stagedText(person);
  const { db } = database;
  const blob = target.deps.ports.blob;
  const firstPut = latch();
  const resume = latch();
  const put = blob.put.bind(blob);
  const write = vi
    .spyOn(blob, 'put')
    .mockImplementationOnce(async (key, body, mediaType, signal) => {
      await put(key, body, mediaType, signal);
      firstPut.resolve();
      await resume.promise;
    });
  const context = serviceContext(db, person);
  const first = confirmUpload(context, person, fileId);
  try {
    await Promise.race([firstPut.promise, first]);
    await confirmUpload(context, person, fileId);
    const winner = (await fileRow(fileId)).storageKey;
    const loser = write.mock.calls[0]?.[0];
    expect(loser).toBeDefined();
    expect(winner).not.toBe(loser);
    if (loser === undefined) throw new Error('Missing losing copy');
    resume.resolve();
    await first;
    await db
      .update(uploadObjects)
      .set({ nextCleanupAt: new Date(0) })
      .where(eq(uploadObjects.storageKey, loser));
    await cleanUpUploads(db, blob, { limit: 100, signal: new AbortController().signal });
    const [deleted] = await db
      .select()
      .from(uploadObjects)
      .where(eq(uploadObjects.storageKey, loser));
    expect(deleted).toMatchObject({
      cleanupAttempts: 1,
      nextCleanupAt: null,
      writeSettledAt: expect.any(Date),
    });
    expect(await blob.head(loser)).toBeUndefined();
    expect(await blob.head(winner)).toMatchObject({ sizeBytes: 4 });
    expect((await fileRow(fileId)).storageKey).toBe(winner);
  } finally {
    resume.resolve();
    await first.catch(() => undefined);
  }
});

describe('saveSignedContractFile', () => {
  const signed = (ownerUserId: string, storageKey = `document/contracts/${newId()}.pdf`) => ({
    ownerUserId,
    storageKey,
    sizeBytes: 1234,
    sha256: 'b'.repeat(64),
    uploadedAt: new Date('2025-01-01T00:00:00Z'),
  });

  it('saves a checked contract PDF row in the caller transaction', async () => {
    const { id: expertId } = await insertAccount(database.db, 'expert');
    const input = signed(expertId);
    const fileId = await database.db.transaction((tx) => saveSignedContractFile(tx, input));
    const [row] = await database.db.select().from(files).where(eq(files.id, fileId));
    expect(row).toMatchObject({
      ownerUserId: expertId,
      kind: 'contract',
      storageKey: input.storageKey,
      contentType: 'application/pdf',
      sizeBytes: 1234,
      sha256: input.sha256,
      uploadedAt: input.uploadedAt,
      checkedAt: null,
      deletedAt: null,
    });
  });

  it.each([
    ['a key outside signed contracts', { storageKey: 'cv/someone.pdf' }],
    ['an empty file', { sizeBytes: 0 }],
    ['a hash that is not SHA-256 hex', { sha256: 'not-a-hash' }],
  ])('refuses %s and saves nothing', async (_, change) => {
    const { id: expertId } = await insertAccount(database.db, 'expert');
    await expect(
      database.db.transaction((tx) =>
        saveSignedContractFile(tx, { ...signed(expertId), ...change }),
      ),
    ).rejects.toThrow('The signed contract PDF does not match what was checked');
    expect(await database.db.$count(files, eq(files.ownerUserId, expertId))).toBe(0);
  });
});
