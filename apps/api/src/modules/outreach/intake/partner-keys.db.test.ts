import { events, intakePartnerKeys, type Db } from '@aptura/db';
import { and, eq, sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, insertAccount, TestBrowser } from '../../../testing/app.js';
import { useTestDatabase } from '../../../testing/database.js';
import {
  createPartnerKey,
  listPartnerKeys,
  MAX_ACTIVE_KEYS_PER_SOURCE,
  revokePartnerKey,
} from './partner-keys.js';
import { signedHeaders } from './signature.js';
import { consumeKeyLimit, KEY_RATE_LIMIT } from './transport.js';

/*
 * The partner key lifecycle on a real database: create (secret shown once),
 * use, rotate with overlap, revoke, expire, rate-limit, and the audit trail.
 * Every person and partner here is made up.
 */

const database = useTestDatabase();
let db: Db;
let ops: { id: string; email: string };

const person = (n: string) => ({
  name: { given: 'Ada', family: 'Example' },
  emails: [`ada.${n}@example.com`],
  consent: { lawfulBasis: 'legitimate_interest' },
});
const batch = (id: string) =>
  JSON.stringify({ schemaVersion: 1, records: [{ sourceRecordId: id, payload: person(id) }] });

async function make(source: 'webhook' | 'agent_batch' | 'referral_form', name = 'Example partner') {
  const { deps } = createTestApp(db);
  const made = await createPartnerKey(deps, { source, name, expiresAt: null, actorUserId: ops.id });
  return { id: made.key.id, keyId: made.key.keyId, secret: made.secret, summary: made.key };
}

async function post(
  key: { keyId: string; secret: string },
  body: string,
  path = '/api/intake/v1/webhook',
) {
  const { app } = createTestApp(db);
  return app.inject({
    method: 'POST',
    url: path,
    headers: { 'content-type': 'application/json', ...signedHeaders(key, body) },
    payload: body,
  });
}

async function keyRow(id: string) {
  const [row] = await db.select().from(intakePartnerKeys).where(eq(intakePartnerKeys.id, id));
  if (row === undefined) throw new Error('no key row');
  return row;
}

async function auditFor(id: string) {
  return db
    .select({ type: events.type, payload: events.payload, actorRole: events.actorRole })
    .from(events)
    .where(and(eq(events.subjectType, 'intake_key'), eq(events.subjectId, id)))
    .orderBy(events.id);
}

const KEY_INVALID = {
  error: { reason: 'key_invalid', message: 'The key is unknown, revoked or expired.' },
};

beforeAll(async () => {
  db = database.db;
  ops = await insertAccount(db, 'ops');
});

describe('partner key lifecycle', () => {
  // Each test starts with no active keys, so the per-source cap never gets in the way.
  beforeEach(async () => {
    await db
      .update(intakePartnerKeys)
      .set({ revokedAt: sql`now()` })
      .where(sql`${intakePartnerKeys.revokedAt} IS NULL`);
  });

  it('shows the secret once and stores only a sealed copy', async () => {
    const key = await make('webhook');
    expect(key.secret).toMatch(/^iks_[A-Za-z0-9_-]{43}$/);
    const row = await keyRow(key.id);
    expect(row.secretCiphertext).not.toContain(key.secret);
    expect(row.secretHint).toBe(key.secret.slice(-4));
    const listed = (await listPartnerKeys(db)).find((item) => item.id === key.id);
    expect(listed).toMatchObject({ keyId: key.keyId, state: 'active', requestCount: 0 });
    expect(JSON.stringify(await listPartnerKeys(db))).not.toContain(key.secret);
    expect(JSON.stringify(await listPartnerKeys(db))).not.toContain(row.secretCiphertext);
    expect(await auditFor(key.id)).toEqual([
      {
        type: 'intake_key.created',
        payload: { source: 'webhook', expires: false },
        actorRole: 'ops',
      },
    ]);
  });

  it('takes a signed batch, counts the use and writes it to the audit trail', async () => {
    const key = await make('webhook');
    const response = await post(key, batch('life-1'));
    expect(response.statusCode).toBe(202);
    const row = await keyRow(key.id);
    expect(row.requestCount).toBe(1);
    expect(row.lastUsedAt).not.toBeNull();
    expect((await auditFor(key.id)).map((event) => [event.type, event.payload])).toEqual([
      ['intake_key.created', { source: 'webhook', expires: false }],
      ['intake_key.used', { source: 'webhook', outcome: 'batch_accepted' }],
    ]);
    const audit = JSON.stringify(await auditFor(key.id));
    expect(audit).not.toContain(key.secret);
    expect(audit).not.toContain('ada.life-1@example.com');
  });

  it('rotates with overlap: old and new keys both work until the old one is revoked, which fails at once', async () => {
    const old = await make('webhook', 'Partner key 2026-11');
    const fresh = await make('webhook', 'Partner key 2026-12');
    expect((await post(old, batch('rot-1'))).statusCode).toBe(202);
    expect((await post(fresh, batch('rot-2'))).statusCode).toBe(202);

    const revoked = await revokePartnerKey(db, { id: old.id, actorUserId: ops.id });
    expect(revoked).toMatchObject({ status: 'revoked', key: { state: 'revoked' } });
    const refused = await post(old, batch('rot-3'));
    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual(KEY_INVALID);
    expect((await post(fresh, batch('rot-4'))).statusCode).toBe(202);

    // A refused request is not a use of the key.
    expect((await keyRow(old.id)).requestCount).toBe(1);
    expect(await revokePartnerKey(db, { id: old.id, actorUserId: ops.id })).toMatchObject({
      status: 'already_revoked',
    });
    expect((await auditFor(old.id)).map((event) => event.type)).toEqual([
      'intake_key.created',
      'intake_key.used',
      'intake_key.revoked',
    ]);
  });

  it('refuses an expired key, an unknown key and a key for another source the same way', async () => {
    const key = await make('webhook');
    await db
      .update(intakePartnerKeys)
      .set({
        createdAt: sql`now() - interval '2 days'`,
        expiresAt: sql`now() - interval '1 day'`,
      })
      .where(eq(intakePartnerKeys.id, key.id));
    const expired = await post(key, batch('exp-1'));
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toEqual(KEY_INVALID);

    const unknown = await post(
      { keyId: 'ik_ffffffffffffffffffffffff', secret: key.secret },
      batch('x'),
    );
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toEqual(KEY_INVALID);

    const agent = await make('agent_batch');
    const crossed = await post(agent, batch('cross-1'));
    expect(crossed.statusCode).toBe(401);
    expect(crossed.json()).toEqual(KEY_INVALID);
  });

  it('refuses a signature made with another secret', async () => {
    const key = await make('webhook');
    const other = await make('webhook');
    const forged = await post({ keyId: key.keyId, secret: other.secret }, batch('forge-1'));
    expect(forged.statusCode).toBe(401);
    expect(forged.json()).toMatchObject({ error: { reason: 'signature_invalid' } });
  });

  it('rate-limits each key on its own, and logs the refusal', async () => {
    const busy = await make('webhook');
    const quiet = await make('webhook');
    const { deps } = createTestApp(db);
    for (let i = 0; i < KEY_RATE_LIMIT.limit; i += 1) await consumeKeyLimit(deps, busy);
    const limited = await post(busy, batch('rl-1'));
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { reason: 'rate_limited' } });
    expect((await post(quiet, batch('rl-2'))).statusCode).toBe(202);
    expect((await auditFor(busy.id)).at(-1)?.payload).toEqual({
      source: 'webhook',
      outcome: 'rate_limited',
    });
  });

  it(`allows at most ${MAX_ACTIVE_KEYS_PER_SOURCE} active keys per source`, async () => {
    for (let i = 0; i < MAX_ACTIVE_KEYS_PER_SOURCE; i += 1) await make('referral_form');
    await expect(make('referral_form')).rejects.toMatchObject({ reason: 'too_many_active_keys' });
  });

  it('answers status reads for the source’s own record IDs only', async () => {
    const key = await make('webhook');
    expect((await post(key, batch('status-1'))).statusCode).toBe(202);
    const body = JSON.stringify({ sourceRecordIds: ['status-1', 'never-sent'] });
    const response = await post(key, body, '/api/intake/v1/webhook/status');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      records: [
        { sourceRecordId: 'status-1', status: 'queued', reasons: [], merged: false },
        { sourceRecordId: 'never-sent', status: 'unknown', reasons: [], merged: false },
      ],
    });
  });
});

describe('ops procedures', () => {
  it('lets ops, and only ops, create, list and revoke keys', async () => {
    const app = createTestApp(db);
    const anonymous = new TestBrowser(app);
    expect((await anonymous.query('ops', 'outreach.intake.keys')).status).not.toBe(200);
    const browser = new TestBrowser(app);
    await browser.signIn('ops', ops.email);
    const created = await browser.mutate('ops', 'outreach.intake.createKey', {
      source: 'linkedin_export',
      name: 'Example recruiter export',
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    expect(created.status).toBe(200);
    const { key, secret } = created.data as { key: { id: string; keyId: string }; secret: string };
    expect(secret).toMatch(/^iks_/);
    const listed = await browser.query('ops', 'outreach.intake.keys');
    expect(JSON.stringify(listed.data)).toContain(key.keyId);
    expect(JSON.stringify(listed.data)).not.toContain(secret);

    const past = await browser.mutate('ops', 'outreach.intake.createKey', {
      source: 'linkedin_export',
      name: 'Already over',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(past.status).toBe(400);

    const revoked = await browser.mutate('ops', 'outreach.intake.revokeKey', { id: key.id });
    expect(revoked.data).toMatchObject({ status: 'revoked' });
  });
});
