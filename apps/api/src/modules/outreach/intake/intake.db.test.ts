import {
  events,
  intakeRecords,
  outboxMessages,
  prospectMerges,
  prospectReviewPairs,
  prospectSourceRecords,
  type Db,
} from '@aptura/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, insertAccount, TestBrowser } from '../../../testing/app.js';
import { useTestDatabase } from '../../../testing/database.js';
import { runDedupToEnd } from '../demo.js';
import { createSource, importRecords, resolveRoot } from '../identity.js';
import { eraseProspect } from '../outreach.js';
import { ADAPTERS } from './sources.js';
import { receive, replay } from './gate.js';
import { importIntakeRecord } from './importer.js';
import { listIntakeSources, listQuarantine, listRecentIntake } from './queries.js';
import { createPartnerKey } from './partner-keys.js';
import { sign, signedHeaders, SIGNATURE_HEADER, TIMESTAMP_HEADER } from './signature.js';
import { consumeSourceLimit, submitBatch } from './transport.js';

/*
 * The whole path on a real database: gate → outbox → worker import → W1
 * prospect → W1 dedup merge and review queue. Every person is made up.
 */

const database = useTestDatabase();
let db: Db;
let ops: { id: string; email: string };

const now = () => new Date().toISOString();
const webhook = (sourceRecordId: string, payload: unknown, schemaVersion = 1) => ({
  source: 'webhook' as const,
  sourceRecordId,
  receivedAt: now(),
  schemaVersion,
  payload,
});
const person = (overrides: Record<string, unknown>) => ({
  name: { given: 'Ada', family: 'Example' },
  emails: ['ada.example@example.com'],
  consent: { lawfulBasis: 'legitimate_interest' },
  ...overrides,
});

async function row(id: string) {
  const [found] = await db.select().from(intakeRecords).where(eq(intakeRecords.id, id));
  if (found === undefined) throw new Error('no intake row');
  return found;
}

async function queuedImports(id: string) {
  const rows = await db
    .select({ id: outboxMessages.id })
    .from(outboxMessages)
    .where(
      and(
        eq(outboxMessages.jobName, 'outreach.import_intake_record'),
        sql`${outboxMessages.payload} ->> 'intakeRecordId' = ${id}`,
      ),
    );
  return rows.length;
}

/** Runs what the worker would: the import job, then the dedup job. */
async function work(id: string) {
  const outcome = await importIntakeRecord(db, id);
  await runDedupToEnd(db);
  return outcome;
}

beforeAll(async () => {
  db = database.db;
  ops = await insertAccount(db, 'ops');
  // People W1 already knows, from an earlier list.
  const sourceId = await db.transaction((tx) =>
    createSource(tx, {
      kind: 'conference_list',
      label: 'Conference speakers 2026',
      createdBy: null,
    }),
  );
  await db.transaction((tx) =>
    importRecords(tx, {
      sourceId,
      actor: null,
      rows: [
        {
          sourceKey: 'lena',
          fullName: 'Dr. Lena Ortiz',
          email: 'lena.ortiz@example.com',
          employer: 'Riverside Oncology Institute',
          title: 'Medical oncologist',
          domains: ['oncology'],
        },
        {
          sourceKey: 'gonzalez',
          fullName: 'Maria Gonzalez',
          email: 'maria.gonzalez@example.com',
          employer: 'Harborview Clinical Research',
          title: 'Biostatistician',
          domains: ['biostatistics', 'clinical trials'],
        },
      ],
    }),
  );
  await runDedupToEnd(db);
});

describe('intake → queue → prospect → dedup', () => {
  it('queues a valid record, imports it with a stable prospect ID, and merges it on email', async () => {
    const [outcome] = await receive(
      db,
      [webhook('wh-lena-1', ADAPTERS.webhook.samples.valid)],
      null,
    );
    expect(outcome).toMatchObject({ status: 'queued', reasons: [] });
    const id = outcome!.intakeRecordId!;
    const queued = await row(id);
    expect(queued.candidate).not.toBeNull();
    expect(queued.provenance).toMatchObject({
      emails: { from: 'json:emails', adapter: 'webhook@1' },
    });
    expect(await queuedImports(id)).toBe(1);

    expect(await work(id)).toBe('imported');
    const imported = await row(id);
    expect(imported).toMatchObject({ status: 'imported', candidate: null, heldPayload: null });
    expect(imported.prospectId).not.toBeNull();

    // The source record W1 saved carries the richer fields under raw.intake.
    const [record] = await db
      .select()
      .from(prospectSourceRecords)
      .where(eq(prospectSourceRecords.personId, imported.prospectId!));
    expect(record).toMatchObject({
      emailNorm: 'lena.ortiz@example.com',
      phoneE164: '+12025550147',
      employerNorm: expect.stringContaining('riverside') as string,
    });
    expect((record!.raw as { intake: { consent: unknown } }).intake.consent).toEqual({
      lawfulBasis: 'legitimate_interest',
      consentGiven: null,
      capturedAt: null,
      noticeVersion: null,
    });

    // The new prospect merged into the Lena W1 already had, by exact email.
    const [merge] = await db
      .select()
      .from(prospectMerges)
      .where(eq(prospectMerges.fromId, imported.prospectId!));
    expect(merge?.rule).toBe('exact_email');
    const [lena] = await db
      .select({ personId: prospectSourceRecords.personId })
      .from(prospectSourceRecords)
      .where(eq(prospectSourceRecords.sourceKey, 'lena'));
    expect(await resolveRoot(db, imported.prospectId!)).toBe(lena!.personId);

    const { items: recent } = await listRecentIntake(db, { limit: 10 });
    expect(recent.find((item) => item.id === id)).toMatchObject({
      merged: true,
      status: 'imported',
    });
  });

  it('sends a near miss to W1 review instead of merging', async () => {
    const [outcome] = await receive(
      db,
      [
        webhook(
          'wh-gonzalez',
          person({
            name: { full: 'María González-Ruiz' },
            emails: ['mgruiz@example.com'],
            jobs: [
              {
                organization: 'Harborview Clinical Research',
                title: 'Biostatistician',
                current: true,
              },
            ],
            specialties: ['biostatistics', 'clinical trials'],
          }),
        ),
      ],
      null,
    );
    await work(outcome!.intakeRecordId!);
    const imported = await row(outcome!.intakeRecordId!);
    expect(await resolveRoot(db, imported.prospectId!)).toBe(imported.prospectId);
    const pairs = await db
      .select()
      .from(prospectReviewPairs)
      .where(
        sql`${imported.prospectId}::uuid IN (${prospectReviewPairs.prospectA}, ${prospectReviewPairs.prospectB})`,
      );
    expect(pairs).toHaveLength(1);
  });

  it('is idempotent on (source, sourceRecordId), and a second delivery of the job does nothing', async () => {
    const payload = person({ emails: ['idem@example.com'], name: { full: 'Idem Example' } });
    const [first] = await receive(db, [webhook('wh-idem', payload)], null);
    const [again] = await receive(
      db,
      [webhook('wh-idem', { ...payload, headline: 'changed' })],
      null,
    );
    expect(first?.status).toBe('queued');
    expect(again).toMatchObject({ status: 'duplicate', intakeRecordId: first?.intakeRecordId });
    expect(await queuedImports(first!.intakeRecordId!)).toBe(1);

    expect(await importIntakeRecord(db, first!.intakeRecordId!)).toBe('imported');
    expect(await importIntakeRecord(db, first!.intakeRecordId!)).toBe('skipped');
    const records = await db
      .select()
      .from(prospectSourceRecords)
      .where(eq(prospectSourceRecords.emailNorm, 'idem@example.com'));
    expect(records).toHaveLength(1);

    // The same ID from another source is another record.
    const [other] = await receive(
      db,
      [
        {
          ...webhook('wh-idem', {
            fullName: 'Idem Example',
            emails: ['idem@example.com'],
            evidenceUrl: 'https://example.com/a',
            confidence: 0.5,
          }),
          source: 'agent_batch',
        },
      ],
      null,
    );
    expect(other?.status).toBe('queued');
  });

  it('quarantines with reasons, takes a fixed resend, and replays a hand fix', async () => {
    const [bad] = await receive(db, [webhook('wh-bad', ADAPTERS.webhook.samples.invalid)], {
      id: ops.id,
    });
    expect(bad).toMatchObject({
      status: 'quarantined',
      reasons: expect.arrayContaining([
        { code: 'unknown_field', path: 'favouriteColour' },
        { code: 'phone_invalid', path: 'phones.0' },
      ]) as unknown,
    });
    expect(await queuedImports(bad!.intakeRecordId!)).toBe(0);
    const {
      items: [held],
    } = await listQuarantine(db, { limit: 5, source: 'webhook' });
    expect(held?.id).toBe(bad!.intakeRecordId);
    expect(held?.heldPayload).toContain('favouriteColour');

    // Still broken: stays quarantined, reasons updated, count kept.
    const still = await replay(db, {
      intakeRecordId: bad!.intakeRecordId!,
      payload: person({ phones: ['nope'] }),
      actorUserId: ops.id,
    });
    expect(still).toEqual({
      status: 'quarantined',
      reasons: [{ code: 'phone_invalid', path: 'phones.0' }],
    });

    const fixed = await replay(db, {
      intakeRecordId: bad!.intakeRecordId!,
      payload: person({
        name: { given: 'Hollis', family: 'Example' },
        emails: ['hollis.example@example.com'],
      }),
      actorUserId: ops.id,
    });
    expect(fixed).toEqual({ status: 'queued', reasons: [] });
    const replayed = await row(bad!.intakeRecordId!);
    expect(replayed).toMatchObject({ replayCount: 2, heldPayload: null, status: 'queued' });
    expect(await queuedImports(bad!.intakeRecordId!)).toBe(1);
    expect(await replay(db, { intakeRecordId: bad!.intakeRecordId!, actorUserId: ops.id })).toEqual(
      {
        status: 'not_quarantined',
        reasons: [],
      },
    );

    // A source that fixes a record and resends it under the same ID also works.
    const [first] = await receive(db, [webhook('wh-resend', person({ emails: ['x@'] }))], null);
    const [second] = await receive(
      db,
      [webhook('wh-resend', person({ emails: ['resend@example.com'] }))],
      null,
    );
    expect([first?.status, second?.status]).toEqual(['quarantined', 'queued']);
    expect(second?.intakeRecordId).toBe(first?.intakeRecordId);
  });

  it('refuses a suppressed person, and erasure drops anything still held', async () => {
    const payload = person({ emails: ['erase.me@example.com'], name: { full: 'Erin Erasable' } });
    const [imported] = await receive(db, [webhook('wh-erase-1', payload)], null);
    await work(imported!.intakeRecordId!);
    const [held] = await receive(
      db,
      [webhook('wh-erase-2', { ...payload, phones: ['bad'] })],
      null,
    );
    expect(held?.status).toBe('quarantined');
    const [queued] = await receive(
      db,
      [{ ...webhook('wh-erase-3', payload), source: 'webhook' }],
      null,
    );
    expect(queued?.status).toBe('queued');

    const prospectId = (await row(imported!.intakeRecordId!)).prospectId!;
    await eraseProspect(db, { prospectId, actorUserId: ops.id });

    for (const id of [held!.intakeRecordId!, queued!.intakeRecordId!]) {
      expect(await row(id)).toMatchObject({
        status: 'rejected',
        heldPayload: null,
        candidate: null,
        reasons: [{ code: 'suppressed', path: '(root)' }],
      });
    }
    expect(await importIntakeRecord(db, queued!.intakeRecordId!)).toBe('skipped');
    const [again] = await receive(db, [webhook('wh-erase-4', payload)], null);
    expect(again).toMatchObject({
      status: 'rejected',
      reasons: [{ code: 'suppressed', path: '(root)' }],
    });
  });

  it('keeps names and addresses out of events and the outbox', async () => {
    const leaked = await db
      .select({ id: events.id })
      .from(events)
      .where(sql`${events.payload}::text ~* '(example\\.com|Lena|Hollis|Ortiz)'`);
    expect(leaked).toHaveLength(0);
    const jobs = await db
      .select({ payload: outboxMessages.payload })
      .from(outboxMessages)
      .where(inArray(outboxMessages.jobName, ['outreach.import_intake_record']));
    for (const { payload } of jobs)
      expect(Object.keys(payload as object)).toEqual(['intakeRecordId']);
  });

  it('counts each source for the Sources page', async () => {
    const sources = await listIntakeSources(db);
    const hook = sources.find(({ source }) => source === 'webhook');
    expect(hook?.counts).toMatchObject({ quarantined: 0, rejected: 3 });
    expect(hook!.counts.accepted).toBeGreaterThanOrEqual(3);
    expect(hook!.counts.merged).toBeGreaterThanOrEqual(1);
    expect(hook!.counts.received).toBe(
      hook!.counts.queued +
        hook!.counts.accepted +
        hook!.counts.quarantined +
        hook!.counts.rejected,
    );
    expect(sources.map(({ source }) => source)).toEqual([
      'csv',
      'agent_batch',
      'webhook',
      'referral_form',
      'linkedin_export',
    ]);
  });
});

describe('transports', () => {
  it('refuses a batch with a repeated record ID or too many records', async () => {
    const deps = { db, env: createTestApp(db).deps.env };
    const one = { sourceRecordId: 'dup', payload: person({}) };
    expect(
      await submitBatch(deps, {
        source: 'webhook',
        schemaVersion: 1,
        records: [one, one],
        actor: null,
      }),
    ).toEqual({
      ok: false,
      reasons: [{ code: 'payload_invalid', path: 'records.sourceRecordId' }],
    });
    const many = Array.from({ length: 101 }, (_, i) => ({ sourceRecordId: `m${i}`, payload: {} }));
    expect(
      await submitBatch(deps, { source: 'webhook', schemaVersion: 1, records: many, actor: null }),
    ).toEqual({
      ok: false,
      reasons: [{ code: 'too_many', path: 'records' }],
    });
  });

  it('rate-limits each source on its own', async () => {
    const deps = { db, env: createTestApp(db).deps.env };
    for (let i = 0; i < 10; i += 1) await consumeSourceLimit(deps, 'linkedin_export');
    await expect(consumeSourceLimit(deps, 'linkedin_export')).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    await expect(consumeSourceLimit(deps, 'referral_form')).resolves.toBeUndefined();
  });

  describe('the signed HTTP route', () => {
    const keys: Partial<Record<string, { keyId: string; secret: string }>> = {};
    const keyFor = async (source: 'webhook' | 'csv') => {
      const existing = keys[source];
      if (existing) return existing;
      const { deps } = createTestApp(db);
      const made = await createPartnerKey(deps, {
        source,
        name: `Test partner (${source})`,
        expiresAt: null,
        actorUserId: ops.id,
      });
      keys[source] = { keyId: made.key.keyId, secret: made.secret };
      return keys[source];
    };
    const post = async (
      source: string,
      body: string,
      headers: Record<string, string> = {},
      sign_ = true,
    ) => {
      const { app } = createTestApp(db);
      const key = await keyFor(source === 'csv' ? 'csv' : 'webhook');
      return app.inject({
        method: 'POST',
        url: `/api/intake/v1/${source}`,
        headers: {
          'content-type': 'application/json',
          ...(sign_ ? signedHeaders(key, body) : {}),
          ...headers,
        },
        payload: body,
      });
    };
    const batch = (records: unknown[]) => JSON.stringify({ schemaVersion: 1, records });

    it('takes a signed batch without an Origin or a cookie', async () => {
      const response = await post(
        'webhook',
        batch([
          { sourceRecordId: 'http-1', payload: person({ emails: ['http.one@example.com'] }) },
        ]),
      );
      expect(response.statusCode).toBe(202);
      expect(response.json()).toMatchObject({ summary: { queued: 1 } });
    });

    it('refuses a bad or stale signature, an unknown source and a malformed batch', async () => {
      const body = batch([{ sourceRecordId: 'http-2', payload: person({}) }]);
      expect((await post('webhook', body, {}, false)).statusCode).toBe(401);
      expect(
        (await post('webhook', body, { [SIGNATURE_HEADER]: `v1=${'0'.repeat(64)}` })).statusCode,
      ).toBe(401);
      const stale = Math.floor(Date.now() / 1000) - 600;
      const staleSignature = sign((await keyFor('webhook')).secret, stale, body);
      const replayed = await post('webhook', body, {
        [TIMESTAMP_HEADER]: String(stale),
        [SIGNATURE_HEADER]: `v1=${staleSignature}`,
      });
      expect(replayed.statusCode).toBe(401);
      expect(replayed.json()).toMatchObject({ error: { reason: 'timestamp_outside_window' } });
      // The webhook key does not open another source, and an unknown source is not there.
      const webhookKey = await keyFor('webhook');
      const crossed = await post('csv', body, signedHeaders(webhookKey, body));
      expect(crossed.statusCode).toBe(401);
      expect(crossed.json()).toEqual({
        error: { reason: 'key_invalid', message: 'The key is unknown, revoked or expired.' },
      });
      expect((await post('nope', body)).statusCode).toBe(404);
      const malformed = await post(
        'webhook',
        JSON.stringify({ schemaVersion: 1, records: [], extra: 1 }),
      );
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json()).toMatchObject({
        reasons: expect.arrayContaining([{ code: 'unknown_field', path: 'extra' }]) as unknown,
      });
    });

    it('refuses a body over 256 kB before reading it', async () => {
      const response = await post('webhook', JSON.stringify({ pad: 'x'.repeat(300_000) }));
      expect(response.statusCode).toBe(413);
    });

    it('takes a CSV source over HTTP with its own key', async () => {
      const response = await post(
        'csv',
        batch([
          {
            sourceRecordId: 'csv-http-1',
            payload: { full_name: 'Ada Example', emails: 'csv.http@example.com' },
          },
        ]),
      );
      expect(response.statusCode).toBe(202);
      expect(response.json()).toMatchObject({ summary: { queued: 1 } });
    });

    it('lets ops test-send through the same gate, and only ops', async () => {
      const app = createTestApp(db);
      const anonymous = new TestBrowser(app);
      expect((await anonymous.query('ops', 'outreach.intake.sources')).status).not.toBe(200);
      const browser = new TestBrowser(app);
      await browser.signIn('ops', ops.email);
      const sent = await browser.mutate('ops', 'outreach.intake.testSend', {
        source: 'webhook',
        text: JSON.stringify(person({ emails: ['test.send@example.com'] })),
      });
      expect(sent.data).toMatchObject({ ok: true, summary: { queued: 1 } });
      const csv = await browser.mutate('ops', 'outreach.intake.testSend', {
        source: 'csv',
        text: ADAPTERS.csv.samples.invalid,
      });
      expect(csv.data).toMatchObject({ ok: true, summary: { quarantined: 1 } });
      const header = await browser.mutate('ops', 'outreach.intake.testSend', {
        source: 'csv',
        text: 'full_name,salary\nAda Example,1',
      });
      expect(header.data).toEqual({
        ok: false,
        reasons: [{ code: 'unknown_field', path: 'csv.header.salary' }],
      });
    });
  });
});
