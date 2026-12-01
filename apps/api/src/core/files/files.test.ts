import {
  appendEventRow,
  events,
  files,
  newId,
  outboxMessages,
  rateLimits,
  users,
  type Db,
  type UserRole,
} from '@aptura/db';
import { S3BlobStore, UPLOAD_LIMITS, type BlobStore } from '@aptura/ports';
import { and, eq, like, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTestApp,
  insertAccount,
  TestBrowser,
  type TestApp,
  withTestReplica,
} from '../../testing/app.js';
import { latch, lockRace } from '../../testing/lock-race.js';
import { useTestDatabase } from '../../testing/database.js';
import { readEvent } from '../events/read-event.js';
import { createViewUrl } from './service.js';

const database = useTestDatabase();
const PDF = 'application/pdf';

let target: TestApp;

beforeEach(async () => {
  target = createTestApp(database.db);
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
  const upload = await requested(person);
  await target.deps.ports.blob.simulateUpload(upload.url, upload.headers, new Uint8Array(4));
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
    .where(and(eq(events.subjectId, fileId), like(events.type, 'file.%')));

describe('requestUpload', () => {
  it('signs exactly the declared size and type, under a key made of ids only', async () => {
    const expert = await signedIn('expert');
    const presign = vi.spyOn(target.deps.ports.blob, 'presignUpload');

    const upload = await requested(expert, { bytes: 1234 });

    const key = `cv/${expert.id}/${upload.fileId}`;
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
    ['one byte too many', { bytes: UPLOAD_LIMITS['cv/'].maxBytes + 1 }, 'upload_too_large'],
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
    for (const contentType of UPLOAD_LIMITS['cv/'].contentTypes) {
      const result = await request(expert, {
        contentType,
        bytes: UPLOAD_LIMITS['cv/'].maxBytes,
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

    expect(await status(expert, video)).toBe(200);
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
    const upload = await requested(expert);
    await target.deps.ports.blob.simulateUpload(upload.url, upload.headers, new Uint8Array(4));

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

  it('checks the stored object without downloading it', async () => {
    const expert = await signedIn('expert');
    const get = vi.spyOn(target.deps.ports.blob, 'get');
    await uploaded(expert);

    expect(get).not.toHaveBeenCalled();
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
    const upload = await requested(expert);
    const { blob } = target.deps.ports;
    vi.spyOn(blob, 'head').mockImplementation(async () => {
      await database.db
        .update(files)
        .set({ deletedAt: new Date() })
        .where(eq(files.id, upload.fileId));
      return { sizeBytes: 4, contentType: PDF };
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

      const { data } = await view(expert, upload.fileId);
      expect(await (await fetch(data?.url ?? '')).text()).toBe('my cv');
    } finally {
      await blob.delete(storageKey);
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
    storageKey: `cv/${owner.id}/${nextId}`,
    contentType: PDF,
    sizeBytes: 4,
    uploadedAt: new Date(),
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
