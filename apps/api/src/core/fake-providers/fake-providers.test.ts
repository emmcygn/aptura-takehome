import type { Env } from '@aptura/config';
import {
  contracts,
  contractTemplates,
  contractTemplateVersions,
  eraseExpertPersonalData,
  fakeProviderStates,
  identityVerifications,
  rateLimits,
  newId,
  type UserRole,
} from '@aptura/db';
import { FakeESign, FakeIdentity } from '@aptura/ports';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import * as cleanupTasks from '../cleanup.js';
import { PgFakeStateStore } from './store.js';

const database = useTestDatabase();
const RETURN_URL = 'http://localhost:5173/onboarding';
const SIGNER = { name: 'Ada Lovelace', email: 'ada@example.test' };

let target: TestApp;

beforeEach(async () => {
  target = createTestApp(database.db);
  await database.db.delete(rateLimits);
});

async function signedIn(role: UserRole, on: TestApp = target) {
  const user = await insertAccount(database.db, role);
  const browser = new TestBrowser(on);
  expect((await browser.signIn(role, user.email)).status).toBe(200);
  return { id: user.id, browser };
}

async function makeContract(expertId: string): Promise<string> {
  const { db } = database;
  const ops = await insertUser(db, 'ops');
  const [templateId, templateVersionId, contractId] = [newId(), newId(), newId()];
  await db.insert(contractTemplates).values({
    id: templateId,
    key: `msa_${templateId.slice(-12)}`,
    name: 'MSA',
    createdBy: ops.id,
  });
  await db.insert(contractTemplateVersions).values({
    id: templateVersionId,
    templateId,
    version: 1,
    body: 'Terms',
    publishedAt: new Date(),
    createdBy: ops.id,
  });
  await db.insert(contracts).values({ id: contractId, expertId, templateId, templateVersionId });
  return contractId;
}

async function startIdentity(expertId: string, on: TestApp = target): Promise<string> {
  const session = await on.deps.ports.identity.createSession({ expertId, returnUrl: RETURN_URL });
  await database.db.insert(identityVerifications).values({
    expertId,
    provider: 'fake',
    providerReference: session.providerRef,
  });
  return session.providerRef;
}

async function startContract(expertId: string, on: TestApp = target): Promise<string> {
  const contractId = await makeContract(expertId);
  const envelope = await on.deps.ports.esign.createEnvelope({
    contractId,
    html: '<p>Terms</p>',
    signer: SIGNER,
    returnUrl: RETURN_URL,
  });
  await database.db
    .update(contracts)
    .set({
      status: 'sent',
      esignProvider: 'fake',
      esignReference: envelope.providerRef,
      sentAt: new Date(),
    })
    .where(eq(contracts.id, contractId));
  return envelope.providerRef;
}

/** Every call the fake pages make, for one identity check and one contract. */
const calls = (browser: TestBrowser, refs: { identity: string; esign: string }) => {
  const [identity, esign] = ['fakeProviders.identity', 'fakeProviders.esign'];
  return {
    identity: [
      () => browser.query('expert', `${identity}.get`, { ref: refs.identity }),
      () =>
        browser.mutate('expert', `${identity}.resolve`, {
          ref: refs.identity,
          outcome: 'approved',
        }),
    ],
    esign: [
      () => browser.query('expert', `${esign}.get`, { ref: refs.esign }),
      () => browser.mutate('expert', `${esign}.sign`, { ref: refs.esign, signature: SIGNER.name }),
      () => browser.mutate('expert', `${esign}.decline`, { ref: refs.esign }),
    ],
  };
};

async function statuses(list: (() => Promise<{ status: number }>)[]): Promise<number[]> {
  const result: number[] = [];
  for (const call of list) result.push((await call()).status);
  return result;
}

describe('fake identity page', () => {
  it('shows the check, resolves it once, and another process sees the result', async () => {
    const expert = await signedIn('expert');
    const ref = await startIdentity(expert.id);
    const resolve = (outcome: string) =>
      expert.browser.mutate('expert', 'fakeProviders.identity.resolve', { ref, outcome });

    const before = await expert.browser.query('expert', 'fakeProviders.identity.get', { ref });
    const first = await resolve('rejected');
    const second = await resolve('approved');

    expect(before.data).toEqual({ status: 'pending', returnUrl: RETURN_URL });
    expect(first.data).toEqual({ status: 'rejected', returnUrl: RETURN_URL });
    expect(second.data).toEqual(first.data);
    const worker = new FakeIdentity({
      expertAppUrl: 'http://localhost:5173',
      store: new PgFakeStateStore(database.db),
    });
    expect(await worker.getResult(ref)).toEqual({ status: 'rejected' });
  });

  it('keeps one answer when two reach different processes together', async () => {
    const expert = await signedIn('expert');
    const ref = await startIdentity(expert.id);
    const identities = [target, createTestApp(database.db)].map(
      (app) => app.deps.ports.identity as FakeIdentity,
    );

    const [a, b] = await Promise.all([
      identities[0]!.resolve(ref, { status: 'approved' }),
      identities[1]!.resolve(ref, { status: 'rejected' }),
    ]);

    expect(a.result).toEqual(b.result);
  });
});

describe('fake signing page', () => {
  it('shows the contract, and signs it only with the right name', async () => {
    const expert = await signedIn('expert');
    const ref = await startContract(expert.id);
    const sign = (signature: string) =>
      expert.browser.mutate('expert', 'fakeProviders.esign.sign', { ref, signature });

    const shown = await expert.browser.query('expert', 'fakeProviders.esign.get', { ref });
    const wrong = await sign('Someone Else');
    const signed = await sign('  ada lovelace ');

    expect(shown.data).toEqual({
      status: 'sent',
      returnUrl: RETURN_URL,
      html: '<p>Terms</p>',
      signerName: SIGNER.name,
    });
    expect(wrong.error?.data.reason).toBe('signature_mismatch');
    expect(signed.data).toEqual({ status: 'signed', returnUrl: RETURN_URL });
    const { signedPdfKey } = await target.deps.ports.esign.getStatus(ref);
    expect(await target.deps.ports.blob.head(signedPdfKey ?? '')).toMatchObject({
      contentType: 'application/pdf',
    });
  });

  it('can be declined, and then no longer signed', async () => {
    const expert = await signedIn('expert');
    const ref = await startContract(expert.id);
    const declined = await expert.browser.mutate('expert', 'fakeProviders.esign.decline', { ref });
    const signed = await expert.browser.mutate('expert', 'fakeProviders.esign.sign', {
      ref,
      signature: SIGNER.name,
    });

    expect(declined.data).toMatchObject({ status: 'declined' });
    expect(signed.data).toMatchObject({ status: 'declined' });
  });
});

describe('access to the fake providers', () => {
  it('is only for the expert who owns the check or contract', async () => {
    const owner = await signedIn('expert');
    const refs = {
      identity: await startIdentity(owner.id),
      esign: await startContract(owner.id),
    };
    const other = await signedIn('expert');
    const ops = await signedIn('ops');
    ops.browser.cookies.set(
      'aptura_session_expert',
      ops.browser.cookies.get('aptura_session_ops') ?? '',
    );
    const all = (browser: TestBrowser) => {
      const { identity, esign } = calls(browser, refs);
      return statuses([...identity, ...esign]);
    };

    expect(await all(new TestBrowser(target))).toEqual([401, 401, 401, 401, 401]);
    expect(await all(ops.browser)).toEqual([403, 403, 403, 403, 403]);
    expect(await all(other.browser)).toEqual([404, 404, 404, 404, 404]);
    expect(await target.deps.ports.identity.getResult(refs.identity)).toEqual({
      status: 'pending',
    });
    expect(await target.deps.ports.esign.getStatus(refs.esign)).toEqual({ status: 'sent' });
    expect(await all(owner.browser)).toEqual([200, 200, 200, 200, 200]);
  });

  it('cannot cross over: an identity ref does not open a contract, or the reverse', async () => {
    const owner = await signedIn('expert');
    const identity = await startIdentity(owner.id);
    const esign = await startContract(owner.id);
    const swapped = calls(owner.browser, { identity: esign, esign: identity });

    const result = await statuses([...swapped.identity, ...swapped.esign]);

    expect(result).toEqual([404, 404, 404, 404, 404]);
    expect(await target.deps.ports.identity.getResult(identity)).toEqual({ status: 'pending' });
    expect(await target.deps.ports.esign.getStatus(esign)).toEqual({ status: 'sent' });
  });

  const off = [404, 404];
  it.each<[string, Partial<Env>, { identity: number[]; esign: number[] }]>([
    ['production', { NODE_ENV: 'production' }, { identity: off, esign: [...off, 404] }],
    [
      'a real identity provider',
      { IDENTITY_PROVIDER: 'vendor' },
      { identity: off, esign: [200, 200, 200] },
    ],
    [
      'a real e-sign provider',
      { ESIGN_PROVIDER: 'vendor' },
      { identity: [200, 200], esign: [...off, 404] },
    ],
  ])('is off for the owner with %s', async (_name, env, expected) => {
    const app = createTestApp(database.db, { env });
    const owner = await signedIn('expert', app);
    const list = calls(owner.browser, {
      identity: await startIdentity(owner.id),
      esign: await startContract(owner.id),
    });

    expect({
      identity: await statuses(list.identity),
      esign: await statuses(list.esign),
    }).toEqual(expected);
  });
});

describe('PgFakeStateStore', () => {
  it('refuses state without an owner, such as an envelope for an unsaved contract', async () => {
    const store = new PgFakeStateStore(database.db);

    await expect(store.set('ref-1', { contractId: newId() })).rejects.toThrow(/needs an owner/);
    await expect(store.set('ref-2', { anything: true })).rejects.toThrow(/needs an owner/);
  });

  it('only replaces exactly what was read, whatever the key order', async () => {
    const store = new PgFakeStateStore(database.db);
    const expert = await insertUser(database.db, 'expert');
    const ref = `fake-idv-${newId()}`;
    const value = { expertId: expert.id, result: { status: 'pending' } };
    await store.set(ref, value);
    await database.db.insert(identityVerifications).values({
      expertId: expert.id,
      provider: 'fake',
      providerReference: ref,
    });

    expect(await store.replace(ref, { expertId: expert.id }, {})).toBe(false);
    expect(
      await store.replace(ref, { result: { status: 'pending' }, expertId: expert.id }, value),
    ).toBe(true);
    expect(await store.get(ref)).toEqual(value);
    expect(await store.replace('missing', value, value)).toBe(false);
  });

  it('a late answer does not bring back what erasure deleted', async () => {
    const expert = await signedIn('expert');
    const ref = await startIdentity(expert.id);
    const store = new PgFakeStateStore(database.db);
    const session = await store.get(ref);

    await database.db.transaction((tx) =>
      eraseExpertPersonalData(tx, expert.id, { actorUserId: null }),
    );

    expect(await store.replace(ref, session, session)).toBe(false);
    const rows = await database.db
      .select()
      .from(fakeProviderStates)
      .where(eq(fakeProviderStates.expertId, expert.id));
    expect(rows).toEqual([]);
  });
});

it.each(['expired', 'cancelled', 'elapsed'] as const)(
  'refuses a %s verification without saving an answer',
  async (status) => {
    const owner = await signedIn('expert');
    const ref = await startIdentity(owner.id);
    await database.db
      .update(identityVerifications)
      .set(status === 'elapsed' ? { expiresAt: new Date(0) } : { status })
      .where(eq(identityVerifications.providerReference, ref));

    const result = await owner.browser.mutate('expert', 'fakeProviders.identity.resolve', {
      ref,
      outcome: 'approved',
    });

    expect(result.status).toBe(404);
    expect(await target.deps.ports.identity.getResult(ref)).toEqual({ status: 'pending' });
  },
);

it('refuses a void contract and leaves its envelope unanswered', async () => {
  const owner = await signedIn('expert');
  const ref = await startContract(owner.id);
  await database.db
    .update(contracts)
    .set({ status: 'voided', voidedAt: new Date() })
    .where(eq(contracts.esignReference, ref));
  const result = await owner.browser.mutate('expert', 'fakeProviders.esign.sign', {
    ref,
    signature: SIGNER.name,
  });

  expect(result.status).toBe(404);
  expect(await target.deps.ports.esign.getStatus(ref)).toEqual({ status: 'sent' });
});

it('cannot finalize a signature if the contract is voided during storage I/O', async () => {
  const owner = await signedIn('expert');
  const ref = await startContract(owner.id);
  const put = target.deps.ports.blob.put.bind(target.deps.ports.blob);
  let key = '';
  vi.spyOn(target.deps.ports.blob, 'put').mockImplementationOnce(async (objectKey, bytes, type) => {
    key = objectKey;
    await put(objectKey, bytes, type);
    await database.db
      .update(contracts)
      .set({ status: 'voided', voidedAt: new Date() })
      .where(eq(contracts.esignReference, ref));
  });

  const result = await owner.browser.mutate('expert', 'fakeProviders.esign.sign', {
    ref,
    signature: SIGNER.name,
  });
  expect(result.status).toBe(404);
  expect(key).not.toBe('');
  expect(await target.deps.ports.blob.head(key)).toBeUndefined();
  expect(await target.deps.ports.esign.getStatus(ref)).toEqual({ status: 'sent' });
});

it('preserves an aged PDF reservation through cleanup so erasure can collect it during PUT', async () => {
  const owner = await signedIn('expert');
  const ref = await startContract(owner.id);
  const put = target.deps.ports.blob.put.bind(target.deps.ports.blob);
  let key = '';
  let collected: string[] = [];
  vi.spyOn(target.deps.ports.blob, 'put').mockImplementationOnce(async (objectKey, bytes, type) => {
    key = objectKey;
    await put(objectKey, bytes, type);
    await database.db.insert(fakeProviderStates).values({
      ref: 'expired-unreferenced-state',
      expertId: owner.id,
      value: {},
    });
    await database.db
      .update(fakeProviderStates)
      .set({ createdAt: sql`now() - interval '91 days'` })
      .where(eq(fakeProviderStates.expertId, owner.id));
    expect((await cleanupTasks.cleanUp(database.db)).fake_provider_states).toBe(1);
    expect(
      await database.db
        .select({ ref: fakeProviderStates.ref })
        .from(fakeProviderStates)
        .where(
          and(
            eq(fakeProviderStates.expertId, owner.id),
            eq(fakeProviderStates.ref, 'expired-unreferenced-state'),
          ),
        ),
    ).toEqual([]);
    const erased = await database.db.transaction((tx) =>
      eraseExpertPersonalData(tx, owner.id, { actorUserId: null }),
    );
    collected = erased.fakePdfKeys;
    await Promise.all(collected.map((key) => target.deps.ports.blob.delete(key)));
  });
  const result = await owner.browser.mutate('expert', 'fakeProviders.esign.sign', {
    ref,
    signature: SIGNER.name,
  });
  expect(result.status).toBe(404);
  expect(key).not.toBe('');
  expect(collected).toContain(key);
  expect(await target.deps.ports.blob.head(key)).toBeUndefined();
});

// Both the reviewed and current schemas can use this fixture. The migration
// itself never probes old local schemas.
async function hasPdfLedger(): Promise<boolean> {
  const [row] = await database.db.execute<{ has_ledger: boolean }>(sql`
    SELECT to_regclass('public.fake_pdf_artifacts') IS NOT NULL AS has_ledger
  `);
  return row?.has_ledger === true;
}

it('deletes a PDF that lands after successful erasure deletion and retries failed cleanup', async () => {
  const owner = await signedIn('expert');
  const ref = await startContract(owner.id);
  const blob = target.deps.ports.blob;
  const put = blob.put.bind(blob);
  let enter!: (key: string) => void;
  let resume!: () => void;
  const entered = new Promise<string>((resolve) => {
    enter = resolve;
  });
  const release = new Promise<void>((resolve) => {
    resume = resolve;
  });
  vi.spyOn(blob, 'put').mockImplementationOnce(async (key, bytes, type) => {
    enter(key);
    await release;
    await put(key, bytes, type);
    throw new Error('upload reply lost');
  });
  const signing = owner.browser.mutate('expert', 'fakeProviders.esign.sign', {
    ref,
    signature: SIGNER.name,
  });
  try {
    const key = await entered;
    const erased = await database.db.transaction((tx) =>
      eraseExpertPersonalData(tx, owner.id, { actorUserId: null }),
    );
    expect(erased.fakePdfKeys).toContain(key);
    await blob.delete(key);
    expect(await blob.head(key)).toBeUndefined();
    resume();
    expect((await signing).status).toBe(500);
    expect(await blob.head(key)).toBeDefined();
    const confirmRecord = (await hasPdfLedger())
      ? sql`SELECT 1 FROM fake_pdf_artifacts WHERE storage_key = ${key}`
      : sql`SELECT 1 FROM fake_provider_states WHERE value->>'signedPdfKey' = ${key}`;
    expect(await database.db.execute(confirmRecord)).toHaveLength(1);

    const due = () =>
      database.db.execute(sql`
      UPDATE fake_pdf_artifacts SET next_cleanup_at = CASE
        WHEN storage_key = ${key} THEN now() - interval '1 second'
        ELSE greatest(next_cleanup_at, now() + interval '10 minutes')
      END
    `);
    const signal = new AbortController().signal;
    const worker = createTestApp(database.db);
    const cleanup = () => cleanupTasks.cleanUpFakePdfs(worker.deps.db, blob, signal);
    const deletion = vi.spyOn(blob, 'delete').mockRejectedValueOnce(new Error('storage down'));
    await due();
    await expect(cleanup()).rejects.toThrow('storage down');
    expect(await blob.head(key)).toBeDefined();
    await due();
    expect(await cleanup()).toBeGreaterThan(0);
    expect(await blob.head(key)).toBeUndefined();

    // A replaceable worker still has the key even after a successful delete.
    await put(key, new Uint8Array([1]), 'application/pdf');
    await due();
    expect(await cleanup()).toBeGreaterThan(0);
    expect(await blob.head(key)).toBeUndefined();
    expect(deletion.mock.calls.filter(([deleted]) => deleted === key)).toHaveLength(3);
    const [record] = await database.db.execute(sql`
      SELECT envelope_ref, can_promote, retry_delete
      FROM fake_pdf_artifacts WHERE storage_key = ${key}
    `);
    expect(record).toMatchObject({ envelope_ref: null, can_promote: false, retry_delete: true });
  } finally {
    resume();
    await signing;
  }
});

it('reclaims a crashed signer’s expired reservations without forgetting its keys', async () => {
  const owner = await signedIn('expert');
  const ref = await startContract(owner.id);
  const store = new PgFakeStateStore(database.db);
  const keys = Array.from({ length: 17 }, () => `document/contracts/${newId()}-signed.pdf`);
  for (const key of keys.slice(0, 16)) expect(await store.reserveArtifact(ref, key)).toBe(true);
  const extra = keys[16] ?? '';
  expect(await store.reserveArtifact(ref, extra)).toBe(false);
  const age = (await hasPdfLedger())
    ? sql`UPDATE fake_pdf_artifacts SET upload_until = now() - interval '1 second'
        WHERE envelope_ref = ${ref}`
    : sql`UPDATE fake_provider_states SET created_at = now() - interval '1 minute'
        WHERE value->>'envelopeRef' = ${ref}`;
  await database.db.execute(age);
  expect(
    await owner.browser.mutate('expert', 'fakeProviders.esign.sign', {
      ref,
      signature: SIGNER.name,
    }),
  ).toMatchObject({ status: 200, data: { status: 'signed' } });
  expect(
    await database.db.execute(sql`
      SELECT 1 FROM fake_pdf_artifacts WHERE envelope_ref = ${ref}
    `),
  ).toHaveLength(16);
});

it.each(['before', 'after'] as const)(
  'orders erasure %s creation of fake identity and signing state',
  async (when) => {
    const { db } = database;
    const owner = await insertUser(db, 'expert');
    const contractId = await makeContract(owner.id);
    const erase = () =>
      db.transaction((tx) => eraseExpertPersonalData(tx, owner.id, { actorUserId: null }));
    const identity = () =>
      target.deps.ports.identity.createSession({ expertId: owner.id, returnUrl: RETURN_URL });
    const envelope = () =>
      target.deps.ports.esign.createEnvelope({
        contractId,
        html: '<p>Terms</p>',
        signer: SIGNER,
        returnUrl: RETURN_URL,
      });
    if (when === 'before') {
      await erase();
      await expect(identity()).rejects.toMatchObject({ name: 'ExpertErasedError' });
      await expect(envelope()).rejects.toMatchObject({ name: 'ExpertErasedError' });
    } else {
      await identity();
      await envelope();
      expect(
        await db.select().from(fakeProviderStates).where(eq(fakeProviderStates.expertId, owner.id)),
      ).toHaveLength(2);
      await erase();
    }
    expect(
      await db.select().from(fakeProviderStates).where(eq(fakeProviderStates.expertId, owner.id)),
    ).toEqual([]);
    await expect(
      db.insert(fakeProviderStates).values({
        ref: 'fake-idv-raw-after-erasure',
        expertId: owner.id,
        value: { kind: 'identity', expertId: owner.id, result: { status: 'pending' } },
      }),
    ).rejects.toMatchObject({
      cause: { code: '23001', constraint_name: 'expert_personal_data_erased' },
    });
  },
);

it.each(['before', 'after'] as const)(
  'orders erasure %s the first fake identity answer and PDF signature',
  async (when) => {
    const { db } = database;
    const owner = await insertUser(db, 'expert');
    const identityRef = await startIdentity(owner.id);
    const signRef = await startContract(owner.id);
    const { identity, esign } = target.deps.ports;
    if (!(identity instanceof FakeIdentity) || !(esign instanceof FakeESign)) {
      throw new Error('Missing test adapters');
    }
    const erase = () =>
      db.transaction((tx) => eraseExpertPersonalData(tx, owner.id, { actorUserId: null }));
    const answer = () => identity.resolve(identityRef, { status: 'approved' });
    const sign = () => esign.resolve(signRef, 'signed');
    if (when === 'before') {
      await erase();
      await expect(answer()).rejects.toMatchObject({ name: 'FakeStateUnavailable' });
      await expect(sign()).rejects.toMatchObject({ name: 'FakeStateUnavailable' });
    } else {
      await expect(answer()).resolves.toMatchObject({ result: { status: 'approved' } });
      const envelope = await sign();
      expect(envelope.status).toBe('signed');
      expect(envelope.signedPdfKey).toBeTypeOf('string');
      const result = await erase();
      expect(result.fakePdfKeys).toContain(envelope.signedPdfKey);
    }
    expect(
      await db.select().from(fakeProviderStates).where(eq(fakeProviderStates.expertId, owner.id)),
    ).toEqual([]);
  },
);
