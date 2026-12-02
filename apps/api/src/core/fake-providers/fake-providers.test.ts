import { createHash } from 'node:crypto';
import type { Env } from '@aptura/config';
import {
  contracts,
  events,
  contractTemplates,
  contractTemplateVersions,
  eraseExpertPersonalData,
  expertProfiles,
  fakePdfArtifacts,
  fakeOperations,
  files,
  fakeProviderStates,
  identityVerifications,
  lockExpertForPersonalData,
  outboxMessages,
  rateLimits,
  newId,
  users,
  type Db,
  type Tx,
  type UserRole,
} from '@aptura/db';
import { FILE_KINDS } from '@aptura/db/enums';
import { FakeESign, FakeIdentity } from '@aptura/ports';
import { and, eq, ne, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTestApp,
  insertAccount,
  TestBrowser,
  type TestApp,
  withTestReplica,
} from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { latch, lockRace, raceErasure, userForUpdate } from '../../testing/lock-race.js';
import * as cleanupTasks from '../cleanup.js';
import { createLogger } from '../logger.js';
import { cleanUpUploads } from '../upload-cleanup.js';
import { PDF, smallPdf } from '../files/file-test-fixtures.js';
import { PgFakeStateStore, readAllowedFakeState } from './store.js';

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

function adapters(db: Db) {
  const store = new PgFakeStateStore(db);
  const expertAppUrl = target.deps.env.EXPERT_APP_URL;
  return {
    identity: new FakeIdentity({ env: { NODE_ENV: 'test' }, expertAppUrl, store }),
    esign: new FakeESign({
      env: { NODE_ENV: 'test' },
      expertAppUrl,
      store,
      blob: target.deps.ports.blob,
    }),
  };
}

function erase(db: Db, expertId: string) {
  return db.transaction((tx) => eraseExpertPersonalData(tx, expertId, { actorUserId: null }));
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
  const session = await on.deps.ports.identity.createSession({
    operationId: newId(),
    expertId,
    returnUrl: RETURN_URL,
  });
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
    operationId: newId(),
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
          answerId: newId(),
          ref: refs.identity,
          outcome: 'approved',
        }),
    ],
    esign: [
      () => browser.query('expert', `${esign}.get`, { ref: refs.esign }),
      () =>
        browser.mutate('expert', `${esign}.sign`, {
          answerId: newId(),
          ref: refs.esign,
          signature: SIGNER.name,
        }),
      () => browser.mutate('expert', `${esign}.decline`, { answerId: newId(), ref: refs.esign }),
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
      expert.browser.mutate('expert', 'fakeProviders.identity.resolve', {
        answerId: newId(),
        ref,
        outcome,
      });

    const before = await expert.browser.query('expert', 'fakeProviders.identity.get', { ref });
    const first = await resolve('rejected');
    const second = await resolve('approved');

    expect(before.data).toEqual({ status: 'pending', returnUrl: RETURN_URL });
    expect(first.data).toEqual({ status: 'rejected', returnUrl: RETURN_URL });
    expect(second.data).toEqual(first.data);
    const worker = new FakeIdentity({
      env: { NODE_ENV: 'test' },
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
      expert.browser.mutate('expert', 'fakeProviders.esign.sign', {
        answerId: newId(),
        ref,
        signature,
      });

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
    const declined = await expert.browser.mutate('expert', 'fakeProviders.esign.decline', {
      answerId: newId(),
      ref,
    });
    const signed = await expert.browser.mutate('expert', 'fakeProviders.esign.sign', {
      answerId: newId(),
      ref,
      signature: SIGNER.name,
    });

    expect(declined.data).toMatchObject({ status: 'declined' });
    expect(signed.data).toMatchObject({ status: 'declined' });
  });
});

it.each([
  ['blank', '<p> &nbsp;</p>'],
  ['hidden on the page', '<p hidden>Terms</p>'],
  // The first version of this check accepted the rest.
  ['inside an unknown attribute', '<p a" hidden b">Terms</p>'],
  ['after a comment that closes at once', '<!--><p hidden>-->Terms'],
  ['after a comment in a style', '<style><!--</style><p hidden>--></style>Terms'],
  ['only blank hieroglyphs', `<p>${String.fromCodePoint(0x13441, 0x13442)}</p>`],
])('refuses to sign a saved contract that is %s, but lets it be declined', async (_name, html) => {
  const expert = await signedIn('expert');
  const other = await signedIn('expert');
  const ref = await startContract(expert.id);
  const store = new PgFakeStateStore(database.db);
  const saved = await store.get(ref);
  if (!saved) throw new Error('Missing envelope');
  // Saved before new agreements had to have text.
  expect(await store.replace(ref, saved, { ...saved, html })).toBe(true);
  const sign = (browser: TestBrowser) =>
    browser.mutate('expert', 'fakeProviders.esign.sign', {
      answerId: newId(),
      ref,
      signature: SIGNER.name,
    });
  const get = (browser: TestBrowser) => browser.query('expert', 'fakeProviders.esign.get', { ref });
  const artifacts = () =>
    database.db.select().from(fakePdfArtifacts).orderBy(fakePdfArtifacts.storageKey);
  const artifactsBefore = await artifacts();
  const put = vi.spyOn(target.deps.ports.blob, 'put');

  expect((await get(expert.browser)).data).toEqual({
    status: 'sent',
    returnUrl: RETURN_URL,
    html,
    signerName: SIGNER.name,
    canSign: false,
  });
  const hiddenFromOthers = await get(other.browser);
  expect([hiddenFromOthers.status, hiddenFromOthers.error?.data.reason]).toEqual([
    404,
    'not_found',
  ]);

  const refused = await sign(expert.browser);
  expect(refused.status).toBe(404);
  expect(refused.error?.data.reason).toBe('not_found');
  // Another expert gets the same reply.
  const outsider = await sign(other.browser);
  expect([outsider.status, outsider.error?.data.reason]).toEqual([404, 'not_found']);
  expect(await store.get(ref)).toEqual({ ...saved, html });
  expect(await target.deps.ports.esign.getStatus(ref)).toEqual({ status: 'sent' });
  expect(put).not.toHaveBeenCalled();
  expect(await artifacts()).toEqual(artifactsBefore);

  const declined = await expert.browser.mutate('expert', 'fakeProviders.esign.decline', {
    answerId: newId(),
    ref,
  });
  expect(declined.data).toEqual({ status: 'declined', returnUrl: RETURN_URL });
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

describe('an answer from a blocked expert', () => {
  const ANSWERS = ['approved', 'rejected', 'signed', 'declined'] as const;
  type AnswerKind = (typeof ANSWERS)[number];
  const isIdentity = (answer: AnswerKind) => answer === 'approved' || answer === 'rejected';

  const setBlocked = (db: Db | Tx, expertId: string, blocked: boolean) =>
    db
      .update(expertProfiles)
      .set({ poolStatus: blocked ? 'blocked' : 'active' })
      .where(eq(expertProfiles.userId, expertId));

  const start = (expertId: string, answer: AnswerKind) =>
    isIdentity(answer) ? startIdentity(expertId) : startContract(expertId);

  function send(browser: TestBrowser, ref: string, answer: AnswerKind, answerId: string) {
    const input = { ref, answerId };
    if (isIdentity(answer)) {
      return browser.mutate('expert', 'fakeProviders.identity.resolve', {
        ...input,
        outcome: answer,
      });
    }
    return answer === 'signed'
      ? browser.mutate('expert', 'fakeProviders.esign.sign', { ...input, signature: SIGNER.name })
      : browser.mutate('expert', 'fakeProviders.esign.decline', input);
  }

  /** What we save, and what the fake provider saves. */
  async function saved() {
    const { db } = database;
    return {
      checks: await db.select().from(identityVerifications).orderBy(identityVerifications.id),
      contracts: await db.select().from(contracts).orderBy(contracts.id),
      files: await db.select().from(files).orderBy(files.id),
      events: await db.select().from(events).orderBy(events.id),
      jobs: await db.select().from(outboxMessages).orderBy(outboxMessages.id),
      limits: await db.select().from(rateLimits).orderBy(rateLimits.keyHash),
      providerRefs: await db.select().from(fakeOperations).orderBy(fakeOperations.ref),
      providerStates: await db.select().from(fakeProviderStates).orderBy(fakeProviderStates.ref),
      pdfs: await db.select().from(fakePdfArtifacts).orderBy(fakePdfArtifacts.storageKey),
    };
  }

  it.each(ANSWERS)('%s saves nothing, then works once they are unblocked', async (answer) => {
    const expert = await signedIn('expert');
    const ref = await start(expert.id, answer);
    await setBlocked(database.db, expert.id, true);
    const put = vi.spyOn(target.deps.ports.blob, 'put');
    const before = await saved();
    const refused = await send(expert.browser, ref, answer, newId());
    expect(refused).toMatchObject({ status: 404, error: { data: { reason: 'not_found' } } });
    expect(await saved()).toEqual(before);
    expect(put).not.toHaveBeenCalled();

    await setBlocked(database.db, expert.id, false);
    expect(await send(expert.browser, ref, answer, newId())).toMatchObject({
      status: 200,
      data: { status: answer },
    });
  });

  const READS = ['identity.get', 'identity.status', 'esign.get', 'esign.status'] as const;
  const hidden = { status: 404, error: { data: { reason: 'not_found' } } };

  /** Every way an answer or a read could reach the provider's saved text. */
  function watchProvider() {
    const { identity, esign, blob } = target.deps.ports;
    const spies = [
      vi.spyOn(identity as FakeIdentity, 'getSession'),
      vi.spyOn(identity as FakeIdentity, 'resolve'),
      vi.spyOn(esign as FakeESign, 'getEnvelope'),
      vi.spyOn(esign as FakeESign, 'resolve'),
      vi.spyOn(blob, 'put'),
    ];
    for (const spy of spies) spy.mockClear();
    return () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  }

  it.each(READS)('%s shows a blocked expert nothing, but still works when paused', async (path) => {
    const expert = await signedIn('expert');
    const ref = await (path.startsWith('identity') ? startIdentity : startContract)(expert.id);
    const read = () => expert.browser.query('expert', `fakeProviders.${path}`, { ref });
    expect((await read()).status).toBe(200);
    await database.db
      .update(expertProfiles)
      .set({ poolStatus: 'paused' })
      .where(eq(expertProfiles.userId, expert.id));
    expect((await read()).status).toBe(200);

    await setBlocked(database.db, expert.id, true);
    const calls = watchProvider();
    const before = await saved();
    const refused = await read();
    expect(refused).toMatchObject(hidden);
    expect(refused.data).toBeUndefined();
    for (const text of ['Terms', SIGNER.name, RETURN_URL, 'pending', 'sent']) {
      expect(refused.raw).not.toContain(text);
    }
    expect(calls()).toBe(0);
    expect(await saved()).toEqual(before);
    await setBlocked(database.db, expert.id, false);
    expect((await read()).status).toBe(200);
  });

  it.each(
    (['identity', 'esign'] as const).flatMap((kind) =>
      (['suspended', 'deactivated', 'erased'] as const).map((to) => ({ kind, to })),
    ),
  )('its $kind state is hidden once the account is $to', async ({ kind, to }) => {
    const owner = await insertUser(database.db, 'expert');
    const ref = await (kind === 'identity' ? startIdentity : startContract)(owner.id);
    const read = () => readAllowedFakeState(database.db, ref, owner.id, kind);
    expect(await read()).toBeDefined();
    if (to === 'erased') await erase(database.db, owner.id);
    else await database.db.update(users).set({ status: to }).where(eq(users.id, owner.id));
    expect(await read()).toBeUndefined();
  });

  it.each(
    (['identity', 'esign'] as const).flatMap((kind) =>
      (['blocked', 'suspended'] as const).flatMap((to) =>
        (['read', 'change'] as const).map((winner) => ({ kind, to, winner })),
      ),
    ),
  )('reading $kind against $to, when the $winner locks first', async (race) => {
    const { kind, to, winner } = race;
    const owner = await insertUser(database.db, 'expert');
    const ref = await (kind === 'identity' ? startIdentity : startContract)(owner.id);
    const before = await saved();
    const read = (db: Db) => readAllowedFakeState(db, ref, owner.id, kind);
    const change = (db: Db) =>
      db.transaction(async (tx) => {
        await lockExpertForPersonalData(tx, owner.id);
        if (to === 'blocked') await setBlocked(tx, owner.id, true);
        else await tx.update(users).set({ status: to }).where(eq(users.id, owner.id));
      });
    const results = await lockRace<unknown, unknown>(database, {
      first: winner === 'read' ? read : change,
      pauseAfter: userForUpdate,
      userId: owner.id,
      second: winner === 'read' ? change : read,
      waitsOn: userForUpdate,
    });
    if (winner === 'read') expect(results[0]).toBeDefined();
    else expect(results[1]).toBeUndefined();
    expect(await read(database.db)).toBeUndefined();
    expect(await saved()).toEqual(before);
  });

  it.each(ANSWERS)('%s never reads the text or makes a PDF once blocked', async (answer) => {
    const expert = await signedIn('expert');
    const ref = await start(expert.id, answer);
    await setBlocked(database.db, expert.id, true);
    const calls = watchProvider();
    const before = await saved();
    expect(await send(expert.browser, ref, answer, newId())).toMatchObject(hidden);
    expect(calls()).toBe(0);
    expect(await saved()).toEqual(before);
  });

  it.each(ANSWERS)(
    '%s is checked again if they are blocked after its first check',
    async (answer) => {
      const expert = await signedIn('expert');
      const ref = await start(expert.id, answer);
      const { identity, esign, blob } = target.deps.ports;
      const put = vi.spyOn(blob, 'put');
      put.mockClear();
      const provider = isIdentity(answer) ? (identity as FakeIdentity) : (esign as FakeESign);
      // The route has checked the account, and is about to ask the provider.
      const resolve = provider.resolve.bind(provider) as (...args: unknown[]) => Promise<never>;
      vi.spyOn(provider, 'resolve').mockImplementationOnce(async (...args: unknown[]) => {
        await setBlocked(database.db, expert.id, true);
        return resolve(...args);
      });
      const before = await saved();
      expect(await send(expert.browser, ref, answer, newId())).toMatchObject(hidden);
      expect(await saved()).toEqual(before);
      expect(put).not.toHaveBeenCalled();
    },
  );

  it.each(ANSWERS)('%s can’t be repeated while blocked, but is kept', async (answer) => {
    const expert = await signedIn('expert');
    const ref = await start(expert.id, answer);
    const answerId = newId();
    const first = await send(expert.browser, ref, answer, answerId);
    expect(first.status, first.raw).toBe(200);
    await setBlocked(database.db, expert.id, true);
    const put = vi.spyOn(target.deps.ports.blob, 'put');
    put.mockClear();
    const before = await saved();
    expect(await send(expert.browser, ref, answer, answerId)).toMatchObject(hidden);
    expect(await saved()).toEqual(before);
    expect(put).not.toHaveBeenCalled();
    await setBlocked(database.db, expert.id, false);
    const repeated = await send(expert.browser, ref, answer, answerId);
    expect([repeated.status, repeated.data]).toEqual([200, first.data]);
    await setBlocked(database.db, expert.id, true);

    // Our own code can still read the saved answer. It checks the account itself.
    const { identity, esign } = target.deps.ports;
    expect(
      isIdentity(answer) ? await identity.getResult(ref) : await esign.getStatus(ref),
    ).toMatchObject({ status: answer });
    // Cleanup doesn't depend on the account.
    const operationId = ref.replace(/^fake-(?:idv|env)-/, '');
    if (isIdentity(answer)) await identity.cleanup(operationId);
    else await esign.cleanup(operationId, { retainPdfKey: null });
    expect(await new PgFakeStateStore(database.db).get(ref)).toBeUndefined();
  });

  // Signing locks the user twice: to reserve its PDF, then to save its answer.
  const races = ANSWERS.flatMap((answer) =>
    (answer === 'signed'
      ? (['block', 'reservation', 'answer'] as const)
      : (['block', 'answer'] as const)
    ).map((winner) => ({ answer, winner })),
  );

  it.each(races)('$answer against a block, when the $winner locks first', async (race) => {
    const { answer, winner } = race;
    const owner = await insertUser(database.db, 'expert');
    const ref = await start(owner.id, answer);
    const before = await saved();
    const { blob } = target.deps.ports;
    const put = blob.put.bind(blob);
    const keys: string[] = [];
    const blocked = latch();
    vi.spyOn(blob, 'put').mockImplementation(async (key, ...rest) => {
      keys.push(key);
      await put(key, ...rest);
      // The block is already waiting, so it's saved before the answer's own lock.
      if (winner === 'reservation') await blocked.promise;
    });
    const block = async (db: Db) => {
      await db.transaction(async (tx) => {
        await lockExpertForPersonalData(tx, owner.id);
        await setBlocked(tx, owner.id, true);
      });
      blocked.resolve();
    };
    const resolve = (db: Db): Promise<unknown> => {
      const { identity, esign } = adapters(db);
      const work: Promise<unknown> =
        answer === 'approved' || answer === 'rejected'
          ? identity.resolve(ref, { status: answer })
          : esign.resolve(ref, answer);
      return work.then(
        () => 'saved',
        (error: unknown) => (error instanceof Error ? error.name : error),
      );
    };
    const results = await lockRace<unknown, unknown>(database, {
      first: winner === 'block' ? block : resolve,
      pauseAfter: userForUpdate,
      userId: owner.id,
      skipMatches: answer === 'signed' && winner === 'answer' ? 1 : 0,
      second: winner === 'block' ? resolve : block,
      waitsOn: userForUpdate,
    });
    const result = results[winner === 'block' ? 1 : 0];
    const { identity, esign } = adapters(database.db);
    const status = isIdentity(answer)
      ? (await identity.getResult(ref)).status
      : (await esign.getStatus(ref)).status;
    if (winner === 'answer') {
      expect([result, status]).toEqual(['saved', answer]);
      return;
    }
    expect(result).toBe('FakeStateUnavailable');
    expect(status).toBe(isIdentity(answer) ? 'pending' : 'sent');
    expect(await saved()).toEqual(before);
    // A PDF is only uploaded if it was reserved first. Then it's deleted.
    expect(keys).toHaveLength(winner === 'reservation' ? 1 : 0);
    for (const key of keys) expect(await blob.head(key)).toBeUndefined();
  });
});

describe('PgFakeStateStore', () => {
  it('refuses state without an owner, such as an envelope for an unsaved contract', async () => {
    const store = new PgFakeStateStore(database.db);

    await expect(
      store.create(`fake-env-${newId()}`, { contractId: newId(), status: 'sent' }),
    ).resolves.toBeUndefined();
    await expect(store.create(`fake-idv-${newId()}`, { anything: true })).resolves.toBeUndefined();
  });

  it('only replaces exactly what was read, whatever the key order', async () => {
    const store = new PgFakeStateStore(database.db);
    const expert = await insertUser(database.db, 'expert');
    const ref = `fake-idv-${newId()}`;
    const value = { expertId: expert.id, result: { status: 'pending' } };
    expect(await store.create(ref, value)).toEqual(value);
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

    const { result } = await raceErasure(database, 'before', expert.id, (db) =>
      new PgFakeStateStore(db).replace(ref, session, session),
    );

    expect(result).toBe(false);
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
      answerId: newId(),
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
    answerId: newId(),
    ref,
    signature: SIGNER.name,
  });

  expect(result.status).toBe(404);
  expect(await target.deps.ports.esign.getStatus(ref)).toEqual({ status: 'sent' });
});

it.each(['void', 'signature'] as const)(
  'orders a signature after PUT when %s locks the contract first',
  async (first) => {
    const owner = await signedIn('expert');
    const ref = await startContract(owner.id);
    const blob = target.deps.ports.blob;
    const contractLock = /select .* from "contracts" .* for no key update$/i;
    const voidContract = (db: Db) =>
      db.transaction(async (tx) => {
        await tx
          .update(contracts)
          .set({ status: 'voided', voidedAt: new Date() })
          .where(eq(contracts.esignReference, ref));
      });
    const sign = (db: Db) =>
      withTestReplica(
        db,
        owner.browser,
        (browser) =>
          browser.mutate('expert', 'fakeProviders.esign.sign', {
            answerId: newId(),
            ref,
            signature: SIGNER.name,
          }),
        { blob },
      );
    const put = blob.put.bind(blob);
    const upload = vi.spyOn(blob, 'put');
    function uploadedPdf() {
      expect(upload).toHaveBeenCalledTimes(1);
      const [call] = upload.mock.calls;
      if (call === undefined) throw new Error('Missing signed PDF upload');
      return call;
    }
    try {
      if (first === 'void') {
        const uploaded = latch();
        const [, result] = await lockRace(database, {
          first: async (db) => {
            await uploaded.promise;
            const [key] = uploadedPdf();
            expect(await blob.head(key)).toMatchObject({ contentType: 'application/pdf' });
            return voidContract(db);
          },
          second: async (db, firstPaused) => {
            upload.mockImplementationOnce(async (...args) => {
              await put(...args);
              uploaded.resolve();
              await firstPaused;
            });
            try {
              return await sign(db);
            } finally {
              uploaded.resolve();
            }
          },
          startSecondEarly: true,
          waitsOn: contractLock,
        });
        const [key] = uploadedPdf();
        expect(result).toMatchObject({ status: 404, error: { data: { reason: 'not_found' } } });
        expect(await target.deps.ports.esign.getStatus(ref)).toEqual({ status: 'sent' });
        expect(await blob.head(key)).toBeUndefined();
      } else {
        const [result] = await lockRace(database, {
          first: sign,
          pauseAfter: contractLock,
          skipMatches: 1, // Reservation also locks the contract before PUT.
          second: async (db) => {
            const [key] = uploadedPdf();
            expect(await blob.head(key)).toMatchObject({ contentType: 'application/pdf' });
            return voidContract(db);
          },
          waitsOn: /update "contracts" set "status" = /i,
        });
        const [key, bytes] = uploadedPdf();
        expect(result).toMatchObject({ status: 200, data: { status: 'signed' } });
        const saved = await target.deps.ports.esign.getStatus(ref);
        expect(saved).toEqual({ status: 'signed', signedPdfKey: key });
        if (saved.signedPdfKey === undefined) throw new Error('Saved signature has no PDF key');
        expect(await blob.head(saved.signedPdfKey)).toEqual({
          contentType: 'application/pdf',
          sizeBytes: bytes.byteLength,
        });
        const stored = await blob.get(saved.signedPdfKey);
        expect(stored).toEqual(bytes);
        expect(new TextDecoder().decode(stored.slice(0, 5))).toBe('%PDF-');
      }
      const [key] = uploadedPdf();
      const db = database.db;
      expect(
        await db.select().from(fakePdfArtifacts).where(eq(fakePdfArtifacts.storageKey, key)),
      ).toEqual([]);
      const [contract] = await db.select().from(contracts).where(eq(contracts.esignReference, ref));
      expect(contract?.status).toBe('voided');
    } finally {
      upload.mockRestore();
    }
  },
);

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
    answerId: newId(),
    ref,
    signature: SIGNER.name,
  });
  expect(result.status).toBe(404);
  expect(key).not.toBe('');
  expect(collected).toContain(key);
  expect(await target.deps.ports.blob.head(key)).toBeUndefined();
});

it('deletes a PDF that lands after the first erasure probe and retries failed cleanup', async () => {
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
    answerId: newId(),
    ref,
    signature: SIGNER.name,
  });
  try {
    const key = await entered;
    const erased = await database.db.transaction((tx) =>
      eraseExpertPersonalData(tx, owner.id, { actorUserId: null }),
    );
    expect(erased.fakePdfKeys).toContain(key);
    const signal = new AbortController().signal;
    const worker = createTestApp(database.db);
    const cleanup = () => cleanupTasks.cleanUpFakePdfs(worker.deps.db, blob, signal);
    const [claim] = await database.db.execute<{ due: boolean }>(sql`
      SELECT next_cleanup_at <= clock_timestamp() AS due
      FROM fake_pdf_artifacts WHERE storage_key = ${key}
    `);
    expect(claim?.due).toBe(true);
    const head = vi.spyOn(blob, 'head');
    await cleanup();
    expect(head.mock.calls.some(([probed]) => probed === key)).toBe(true);
    expect(await blob.head(key)).toBeUndefined();
    resume();
    expect(await signing).toMatchObject({
      status: 503,
      error: { data: { reason: 'provider_unavailable' } },
    });
    expect(await blob.head(key)).toBeDefined();
    expect(
      await database.db.select().from(fakePdfArtifacts).where(eq(fakePdfArtifacts.storageKey, key)),
    ).toHaveLength(1);

    const due = () =>
      database.db.execute(sql`
      UPDATE fake_pdf_artifacts SET upload_until = CASE
        WHEN storage_key = ${key} THEN now() - interval '1 second'
        ELSE upload_until
      END, next_cleanup_at = CASE
        WHEN storage_key = ${key} THEN now() - interval '1 second'
        ELSE greatest(next_cleanup_at, now() + interval '10 minutes')
      END
    `);
    const deleteObject = blob.delete.bind(blob);
    let failed = false;
    const deletion = vi.spyOn(blob, 'delete').mockImplementation(async (objectKey, abort) => {
      if (objectKey === key && !failed) {
        failed = true;
        throw new Error('storage down');
      }
      await deleteObject(objectKey, abort);
    });
    const [followUp] = await database.db.execute<{ scheduled: boolean }>(sql`
      SELECT next_cleanup_at = upload_until AS scheduled
      FROM fake_pdf_artifacts WHERE storage_key = ${key}
    `);
    expect(followUp?.scheduled).toBe(true);
    // Advance beyond the upload window, then let the real claim handle the retry.
    await due();
    await expect(cleanup()).rejects.toThrow('storage down');
    expect(await blob.head(key)).toBeDefined();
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
    for (let remaining = 0; remaining < 2; remaining++) {
      await due();
      await cleanup();
    }
    // An ambiguous write can still appear after the ordinary probes.
    await put(key, new Uint8Array([1]), 'application/pdf');
    await due();
    await cleanup();
    expect(await blob.head(key)).toBeUndefined();
    const [finished] = await database.db
      .select()
      .from(fakePdfArtifacts)
      .where(eq(fakePdfArtifacts.storageKey, key));
    expect(finished).toMatchObject({ nextCleanupAt: null, cleanupAttempts: 5 });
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
  await database.db
    .update(fakePdfArtifacts)
    .set({ uploadUntil: new Date(0) })
    .where(eq(fakePdfArtifacts.envelopeRef, ref));
  expect(
    await owner.browser.mutate('expert', 'fakeProviders.esign.sign', {
      answerId: newId(),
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

it.each([
  ['before', 'identity'],
  ['after', 'identity'],
  ['before', 'envelope'],
  ['after', 'envelope'],
] as const)('orders erasure %s creation of fake %s state', async (when, kind) => {
  const { db } = database;
  const owner = await insertUser(db, 'expert');
  const contractId = await makeContract(owner.id);
  const operationId = newId();
  await raceErasure(
    database,
    when,
    owner.id,
    async (db) => {
      const { identity, esign } = adapters(db);
      const created =
        kind === 'identity'
          ? identity.createSession({ operationId, expertId: owner.id, returnUrl: RETURN_URL })
          : esign.createEnvelope({
              operationId,
              contractId,
              html: '<p>Terms</p>',
              signer: SIGNER,
              returnUrl: RETURN_URL,
            });
      if (when === 'before') {
        await expect(created).rejects.toMatchObject({ name: 'ExpertErasedError' });
      } else {
        await expect(created).resolves.toMatchObject({ providerRef: expect.any(String) });
      }
    },
    {
      inspectWriter: async (tx) => {
        const states = await tx
          .select()
          .from(fakeProviderStates)
          .where(eq(fakeProviderStates.expertId, owner.id));
        expect(states).toEqual([
          expect.objectContaining({
            ref: expect.stringMatching(kind === 'identity' ? /^fake-idv-/ : /^fake-env-/),
          }),
        ]);
      },
    },
  );
  expect(
    await db.select().from(fakeProviderStates).where(eq(fakeProviderStates.expertId, owner.id)),
  ).toEqual([]);
  const ref = `fake-${kind === 'identity' ? 'idv' : 'env'}-${operationId}`;
  expect(await db.select().from(fakeOperations).where(eq(fakeOperations.ref, ref))).toEqual([
    { ref },
  ]);
  const other = await insertUser(db, 'expert');
  const otherContractId = await makeContract(other.id);
  const { identity, esign } = adapters(db);
  await expect(
    kind === 'identity'
      ? identity.createSession({ operationId, expertId: other.id, returnUrl: RETURN_URL })
      : esign.createEnvelope({
          operationId,
          contractId: otherContractId,
          html: '<p>Other</p>',
          signer: SIGNER,
          returnUrl: RETURN_URL,
        }),
  ).rejects.toMatchObject({ name: 'FakeStateUnavailable' });
  await expect(
    db.insert(fakeProviderStates).values({
      ref: `fake-idv-raw-after-erasure-${owner.id}`,
      expertId: owner.id,
      value: { kind: 'identity', expertId: owner.id, result: { status: 'pending' } },
    }),
  ).rejects.toMatchObject({
    cause: { code: '23001', constraint_name: 'expert_personal_data_erased' },
  });
});

it.each(['before', 'after'] as const)(
  'orders erasure %s the first fake identity answer',
  async (when) => {
    const { db } = database;
    const owner = await insertUser(db, 'expert');
    const ref = await startIdentity(owner.id);
    await raceErasure(database, when, owner.id, async (db) => {
      const answer = adapters(db).identity.resolve(ref, { status: 'approved' });
      if (when === 'before') {
        await expect(answer).rejects.toMatchObject({ name: 'FakeStateUnavailable' });
      } else {
        await expect(answer).resolves.toMatchObject({ result: { status: 'approved' } });
      }
    });
    expect(await new PgFakeStateStore(db).get(ref)).toBeUndefined();
  },
);

it.each(['before', 'after'] as const)(
  'orders erasure %s the first fake PDF signature',
  async (when) => {
    const { db } = database;
    const owner = await insertUser(db, 'expert');
    const ref = await startContract(owner.id);
    const { erasure, result: key } = await raceErasure(
      database,
      when,
      owner.id,
      async (db) => {
        const signature = adapters(db).esign.resolve(ref, 'signed');
        if (when === 'before') {
          await expect(signature).rejects.toMatchObject({ name: 'FakeStateUnavailable' });
          return undefined;
        }
        const envelope = await signature;
        expect(envelope.status).toBe('signed');
        expect(envelope.signedPdfKey).toBeTypeOf('string');
        return envelope.signedPdfKey;
      },
      // Reservation must finish before the signature transaction competes with erasure.
      { skipMatches: 1 },
    );
    if (when === 'after') expect(erasure.fakePdfKeys).toContain(key);
    else expect(erasure.fakePdfKeys).toEqual([]);
    expect(await new PgFakeStateStore(db).get(ref)).toBeUndefined();
  },
);

it('waits on the expert when erasure starts during the signature PUT', async () => {
  const { db } = database;
  const owner = await insertUser(db, 'expert');
  const ref = await startContract(owner.id);
  const blob = target.deps.ports.blob;
  const put = blob.put.bind(blob);
  const uploaded = latch();
  const deletion = vi.spyOn(blob, 'delete');
  let key = '';
  const [erasure] = await lockRace(database, {
    first: async (db) => {
      await uploaded.promise;
      return erase(db, owner.id);
    },
    second: async (db, firstPaused) => {
      const upload = vi
        .spyOn(blob, 'put')
        .mockImplementationOnce(async (objectKey, bytes, type) => {
          key = objectKey;
          await put(objectKey, bytes, type);
          uploaded.resolve();
          await firstPaused;
        });
      try {
        await expect(adapters(db).esign.resolve(ref, 'signed')).rejects.toMatchObject({
          name: 'FakeStateUnavailable',
        });
      } finally {
        uploaded.resolve();
        upload.mockRestore();
      }
    },
    startSecondEarly: true,
    waitsOn: userForUpdate,
  });
  expect(key).not.toBe('');
  expect(erasure.fakePdfKeys).toContain(key);
  expect(await new PgFakeStateStore(db).get(ref)).toBeUndefined();
  const [cleanup] = await db
    .select()
    .from(fakePdfArtifacts)
    .where(eq(fakePdfArtifacts.storageKey, key));
  expect(cleanup).toBeUndefined();
  expect(deletion.mock.calls.filter(([deleted]) => deleted === key)).toHaveLength(1);
  expect(await blob.head(key)).toBeUndefined();
});

it('makes erasure wait for a pending fake PDF reservation and keeps its cleanup key', async () => {
  const { db } = database;
  const owner = await insertUser(db, 'expert');
  const ref = await startContract(owner.id);
  const key = `document/contracts/${newId()}-signed.pdf`;
  const { result, erasure } = await raceErasure(database, 'after', owner.id, (db) =>
    new PgFakeStateStore(db).reserveArtifact(ref, key),
  );
  expect(result).toBe(true);
  expect(erasure.fakePdfKeys).toContain(key);
  const [reservation] = await db
    .select()
    .from(fakePdfArtifacts)
    .where(eq(fakePdfArtifacts.storageKey, key));
  expect(reservation).toMatchObject({ envelopeRef: null, canPromote: false, retryDelete: true });
});

it('returns only the owner’s identity status and replays a changed answer under the same ID', async () => {
  const owner = await signedIn('expert');
  const other = await signedIn('expert');
  const ref = await startIdentity(owner.id);
  const status = (browser: TestBrowser, session = ref) =>
    browser.query('expert', 'fakeProviders.identity.status', { ref: session });
  const answerId = newId();
  const answer = (outcome: 'approved' | 'rejected') =>
    owner.browser.mutate('expert', 'fakeProviders.identity.resolve', { ref, answerId, outcome });
  expect((await status(owner.browser)).data).toEqual({ status: 'pending', returnUrl: RETURN_URL });
  expect((await status(other.browser)).error?.data.reason).toBe('not_found');
  const first = await answer('approved');
  expect(first.data).toEqual({ status: 'approved', returnUrl: RETURN_URL });
  const savedAnswer = () => new PgFakeStateStore(database.db).get(ref);
  expect((await answer('rejected')).data).toEqual(first.data);
  await expect(savedAnswer()).resolves.toMatchObject({ answerId });
  const compete = await owner.browser.mutate('expert', 'fakeProviders.identity.resolve', {
    ref,
    answerId: newId(),
    outcome: 'rejected',
  });
  expect(compete.data).toEqual(first.data);
  await expect(savedAnswer()).resolves.toMatchObject({ answerId });
  expect((await status(owner.browser)).data).toEqual(first.data);
  const expired = await startIdentity(other.id);
  await database.db
    .update(identityVerifications)
    .set({ expiresAt: new Date(Date.now() - 60_000) })
    .where(eq(identityVerifications.providerReference, expired));
  const unavailable = await status(other.browser, expired);
  const missing = await status(other.browser, 'missing');
  expect(unavailable.status).toBe(404);
  expect(unavailable.error?.data.reason).toBe(missing.error?.data.reason);
});

it('replays a saved decline from sign with the same ID and exposes no PDF key in status', async () => {
  const owner = await signedIn('expert');
  const other = await signedIn('expert');
  const ref = await startContract(owner.id);
  const answerId = newId();
  const status = (browser: TestBrowser) =>
    browser.query('expert', 'fakeProviders.esign.status', { ref });
  expect((await status(owner.browser)).data).toEqual({ status: 'sent', returnUrl: RETURN_URL });
  expect((await status(other.browser)).error?.data.reason).toBe('not_found');
  const declined = await owner.browser.mutate('expert', 'fakeProviders.esign.decline', {
    ref,
    answerId,
  });
  const replay = await owner.browser.mutate('expert', 'fakeProviders.esign.sign', {
    ref,
    answerId,
    signature: 'A different name',
  });
  expect(declined.data).toEqual({ status: 'declined', returnUrl: RETURN_URL });
  const savedAnswer = () => new PgFakeStateStore(database.db).get(ref);
  expect(replay.data).toEqual(declined.data);
  await expect(savedAnswer()).resolves.toMatchObject({ answerId });
  const compete = await owner.browser.mutate('expert', 'fakeProviders.esign.sign', {
    ref,
    answerId: newId(),
    signature: 'A different name',
  });
  expect(compete.data).toEqual(declined.data);
  await expect(savedAnswer()).resolves.toMatchObject({ answerId });
  expect((await status(owner.browser)).data).toEqual(declined.data);
});

it.each(['identity', 'esign'] as const)(
  'serializes concurrent %s creates on the expert',
  async (kind) => {
    const owner = await insertUser(database.db, 'expert');
    const contractId = await makeContract(owner.id);
    const operationId = newId();
    const create = async (db: Db) =>
      kind === 'identity'
        ? adapters(db).identity.createSession({
            operationId,
            expertId: owner.id,
            returnUrl: RETURN_URL,
          })
        : adapters(db).esign.createEnvelope({
            operationId,
            contractId,
            html: '<p>Terms</p>',
            signer: SIGNER,
            returnUrl: RETURN_URL,
          });
    const [first, second] = await lockRace(database, {
      first: create,
      pauseAfter: userForUpdate,
      userId: owner.id,
      second: create,
      waitsOn: userForUpdate,
    });
    expect(second).toEqual(first);
  },
);

it.each([
  ['identity', 'create'],
  ['identity', 'cleanup'],
  ['esign', 'create'],
  ['esign', 'cleanup'],
] as const)('fences %s operations when %s wins', async (kind, first) => {
  const owner = await insertUser(database.db, 'expert');
  const contractId = await makeContract(owner.id);
  const operationId = newId();
  const create = async (db: Db) =>
    kind === 'identity'
      ? adapters(db).identity.createSession({
          operationId,
          expertId: owner.id,
          returnUrl: RETURN_URL,
        })
      : adapters(db).esign.createEnvelope({
          operationId,
          contractId,
          html: '<p>Terms</p>',
          signer: SIGNER,
          returnUrl: RETURN_URL,
        });
  const close = (db: Db) =>
    kind === 'identity'
      ? adapters(db).identity.cleanup(operationId)
      : adapters(db).esign.cleanup(operationId, { retainPdfKey: null });
  const closed = (db: Db) =>
    expect(create(db)).rejects.toMatchObject({ name: 'FakeStateUnavailable' });
  const waitsOn = /insert into "fake_operations"/i;
  if (first === 'create') {
    await lockRace(database, { first: create, second: close, waitsOn });
  } else {
    await lockRace(database, { first: close, second: closed, waitsOn });
  }
  await close(database.db);
  await closed(database.db);
});

it.each(['approved', 'rejected'] as const)(
  'keeps %s when that identity answer acquires the lock first',
  async (status) => {
    const owner = await insertUser(database.db, 'expert');
    const ref = await startIdentity(owner.id);
    const [first, second] = await lockRace(database, {
      first: (db) => adapters(db).identity.resolve(ref, { status }, newId()),
      pauseAfter: userForUpdate,
      userId: owner.id,
      second: (db) =>
        adapters(db).identity.resolve(
          ref,
          {
            status: status === 'approved' ? 'rejected' : 'approved',
          },
          newId(),
        ),
      waitsOn: userForUpdate,
    });
    expect(first.result.status).toBe(status);
    expect(second.result).toEqual(first.result);
  },
);

it.each(['answer', 'cleanup'] as const)(
  'fences an existing identity link when %s locks first',
  async (first) => {
    const owner = await insertUser(database.db, 'expert');
    const ref = await startIdentity(owner.id);
    const operationId = ref.slice('fake-idv-'.length);
    const close = (db: Db) => adapters(db).identity.cleanup(operationId);
    const answer = (db: Db) => adapters(db).identity.resolve(ref, { status: 'approved' }, newId());
    const locks = { pauseAfter: userForUpdate, userId: owner.id, waitsOn: userForUpdate };
    if (first === 'answer') {
      const [saved] = await lockRace(database, { ...locks, first: answer, second: close });
      expect(saved.result.status).toBe('approved');
    } else {
      await lockRace(database, {
        ...locks,
        first: close,
        second: (db) => expect(answer(db)).rejects.toMatchObject({ name: 'FakeStateUnavailable' }),
      });
    }
    expect(await adapters(database.db).identity.getSession(ref)).toBeUndefined();
  },
);

it.each(['signed', 'declined'] as const)(
  'keeps %s when that e-sign answer acquires the lock first',
  async (outcome) => {
    const owner = await insertUser(database.db, 'expert');
    const ref = await startContract(owner.id);
    const [first, second] = await lockRace(database, {
      first: (db) => adapters(db).esign.resolve(ref, outcome, newId()),
      pauseAfter: userForUpdate,
      userId: owner.id,
      skipMatches: outcome === 'signed' ? 1 : 0,
      second: (db) =>
        adapters(db).esign.resolve(ref, outcome === 'signed' ? 'declined' : 'signed', newId()),
      waitsOn: userForUpdate,
    });
    expect(first.status).toBe(outcome);
    expect(second).toEqual(first);
  },
);

it.each(['upload', 'cleanup'] as const)(
  'removes an unfiled PDF when %s finishes first',
  async (order) => {
    const owner = await insertUser(database.db, 'expert');
    const ref = await startContract(owner.id);
    const operationId = ref.slice('fake-env-'.length);
    const blob = target.deps.ports.blob;
    const put = blob.put.bind(blob);
    const uploadEntered = latch();
    const close = (db: Db) => adapters(db).esign.cleanup(operationId, { retainPdfKey: null });
    let key = '';
    const upload = vi.spyOn(blob, 'put');
    try {
      if (order === 'upload') {
        const [saved] = await lockRace(database, {
          first: (db) => adapters(db).esign.resolve(ref, 'signed', newId()),
          pauseAfter: userForUpdate,
          userId: owner.id,
          skipMatches: 1,
          second: close,
          waitsOn: userForUpdate,
        });
        key = saved.signedPdfKey ?? '';
        expect(saved.status).toBe('signed');
      } else {
        await lockRace(database, {
          first: async (db) => {
            await uploadEntered.promise;
            await close(db);
          },
          pauseAfter: userForUpdate,
          userId: owner.id,
          second: async (db, firstPaused) => {
            upload.mockImplementationOnce(async (objectKey, bytes, type) => {
              key = objectKey;
              uploadEntered.resolve();
              await firstPaused;
              await put(objectKey, bytes, type);
            });
            try {
              await expect(
                adapters(db).esign.resolve(ref, 'signed', newId()),
              ).rejects.toMatchObject({
                name: 'FakeStateUnavailable',
              });
            } finally {
              uploadEntered.resolve();
            }
          },
          startSecondEarly: true,
          waitsOn: userForUpdate,
        });
      }
    } finally {
      upload.mockRestore();
    }
    expect(key).not.toBe('');
    if (order === 'cleanup') {
      await cleanupTasks.cleanUpFakePdfs(database.db, blob, new AbortController().signal);
    }
    expect(await blob.head(key)).toBeUndefined();
    expect(await adapters(database.db).esign.getEnvelope(ref)).toBeUndefined();
  },
);

it.each([true, false])(
  'routes an erased signed PDF with filed evidence=%s to one cleanup owner',
  async (linked) => {
    const { db } = database;
    const owner = await insertUser(db, 'expert');
    const ref = await startContract(owner.id);
    const { signedPdfKey: key } = await adapters(db).esign.resolve(ref, 'signed', newId());
    if (key === undefined) throw new Error('Missing signed PDF');

    const blob = target.deps.ports.blob;
    const [contract] = await db
      .select({ id: contracts.id })
      .from(contracts)
      .where(eq(contracts.esignReference, ref));
    if (contract === undefined) throw new Error('Missing contract');
    if (linked) {
      const fileId = newId();
      const sha256 = 'a'.repeat(64);
      await db.insert(files).values({
        id: fileId,
        ownerUserId: owner.id,
        kind: 'contract',
        storageKey: key,
        contentType: 'application/pdf',
        sizeBytes: (await blob.head(key))?.sizeBytes ?? 0,
        uploadedAt: new Date(),
        sha256,
      });
      await db
        .update(contracts)
        .set({
          status: 'signed',
          signedAt: new Date(),
          signedFileId: fileId,
          signedSha256: sha256,
        })
        .where(eq(contracts.id, contract.id));
    }
    const remove = vi.spyOn(blob, 'delete');
    const cleanup = async (db: Db) => {
      const signal = new AbortController().signal;
      await cleanUpUploads(db, blob, { limit: 100, signal });
      await cleanupTasks.cleanUpFakePdfs(db, blob, signal);
    };

    await deferOtherPdfCleanup(db, key);
    const erased = await erase(db, owner.id);
    expect(erased.storageKeys).toEqual([]);
    expect(erased.fakePdfKeys).toEqual(linked ? [] : [key]);
    await cleanup(db);
    expect((await blob.head(key)) !== undefined).toBe(linked);
    if (linked) {
      const released = await db.transaction((tx) =>
        eraseExpertPersonalData(tx, owner.id, {
          actorUserId: null,
          keepSignedContracts: false,
          approvedSignedContractIds: [contract.id],
        }),
      );
      const documentedCaller = async () => {
        for (const owned of released.storageKeys) {
          if (await blob.head(owned)) await blob.delete(owned);
        }
      };
      // A share lock on the file isolates the retirement claim from the user lock.
      await lockRace(database, {
        first: (db) =>
          db.transaction(async (tx) => {
            await tx
              .select({ id: files.id })
              .from(files)
              .where(eq(files.storageKey, key))
              .for('share');
          }),
        second: async (db) => {
          await Promise.all([cleanup(db), documentedCaller()]);
        },
        waitsOn:
          /select "id", "owner_user_id", "storage_key", "deleted_at" from "files" .* for no key update$/i,
      });
      expect(released.storageKeys).toEqual([]);
    }
    await erase(db, owner.id);
    await cleanup(db);
    expect(await blob.head(key)).toBeUndefined();
    expect(remove.mock.calls.filter(([deleted]) => deleted === key)).toEqual([
      [key, expect.any(AbortSignal)],
    ]);
    expect(
      await db
        .select()
        .from(events)
        .where(and(eq(events.expertId, owner.id), eq(events.type, 'user.erased'))),
    ).toHaveLength(1);
  },
);

it('shares the PDF deletion claim between explicit provider cleanup and the worker', async () => {
  const { db } = database;
  const owner = await insertUser(db, 'expert');
  const ref = await startContract(owner.id);
  const esign = adapters(db).esign;
  const { signedPdfKey: key } = await esign.resolve(ref, 'signed', newId());
  if (key === undefined) throw new Error('Missing signed PDF');
  await deferOtherPdfCleanup(db, key);
  await erase(db, owner.id);

  const blob = target.deps.ports.blob;
  const entered = latch();
  const proceed = latch();
  const head = blob.head.bind(blob);
  const call = vi.spyOn(blob, 'head').mockImplementationOnce(async (storageKey) => {
    expect(storageKey).toBe(key);
    entered.resolve();
    await proceed.promise;
    return head(storageKey);
  });
  const remove = vi.spyOn(blob, 'delete');
  const explicit = esign.cleanup(ref.slice('fake-env-'.length), { retainPdfKey: null });
  try {
    await Promise.race([entered.promise, explicit]);
    expect(call).toHaveBeenCalledWith(key);
    await cleanupTasks.cleanUpFakePdfs(db, blob, new AbortController().signal);
    expect(remove.mock.calls.filter(([deleted]) => deleted === key)).toEqual([]);
  } finally {
    proceed.resolve();
    await explicit;
    call.mockRestore();
  }
  expect(remove.mock.calls.filter(([deleted]) => deleted === key)).toEqual([[key]]);
  expect(await blob.head(key)).toBeUndefined();
});

function deferOtherPdfCleanup(db: Db, key: string) {
  return db
    .update(fakePdfArtifacts)
    .set({
      nextCleanupAt: sql`greatest(${fakePdfArtifacts.nextCleanupAt}, clock_timestamp() + interval '1 hour')`,
    })
    .where(
      and(ne(fakePdfArtifacts.storageKey, key), sql`${fakePdfArtifacts.nextCleanupAt} IS NOT NULL`),
    );
}

it.each([
  { path: 'worker', offset: 60_000 },
  { path: 'worker', offset: -60_000 },
  { path: 'explicit', offset: 60_000 },
  { path: 'explicit', offset: -60_000 },
] as const)(
  'cleans erased PDFs through $path when only Node is skewed by $offset ms',
  async ({ path, offset }) => {
    const { db } = database;
    const owner = await insertUser(db, 'expert');
    const ref = await startContract(owner.id);
    const esign = adapters(db).esign;
    const { signedPdfKey: key } = await esign.resolve(ref, 'signed', newId());
    if (!key) throw new Error('Missing signed PDF');
    const { blob } = target.deps.ports;
    expect(await blob.head(key)).toBeDefined();
    await deferOtherPdfCleanup(db, key);

    vi.setSystemTime(Date.now() + offset);
    try {
      await erase(db, owner.id);
      const [row] = await db
        .select({
          due: sql<boolean>`${fakePdfArtifacts.nextCleanupAt} <= clock_timestamp()`,
          uploadSkew: sql<number>`abs(extract(epoch from (clock_timestamp() - ${fakePdfArtifacts.uploadUntil})))::float8`,
          cleanupSkew: sql<number>`abs(extract(epoch from (clock_timestamp() - ${fakePdfArtifacts.nextCleanupAt})))::float8`,
        })
        .from(fakePdfArtifacts)
        .where(eq(fakePdfArtifacts.storageKey, key));
      expect(row?.due).toBe(true);
      expect(row?.uploadSkew).toBeLessThan(30);
      expect(row?.cleanupSkew).toBeLessThan(30);
      if (path === 'worker')
        await cleanupTasks.cleanUpFakePdfs(db, blob, new AbortController().signal);
      else await esign.cleanup(ref.slice('fake-env-'.length), { retainPdfKey: null });
      expect(await blob.head(key)).toBeUndefined();
      expect(
        await db.select().from(fakePdfArtifacts).where(eq(fakePdfArtifacts.storageKey, key)),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('retries cleanup after erasure and preserves filed evidence and its deleted-file policy', async () => {
  const owner = await insertUser(database.db, 'expert');
  const ref = await startContract(owner.id);
  const operationId = ref.slice('fake-env-'.length);
  const { esign } = adapters(database.db);
  const { signedPdfKey } = await esign.resolve(ref, 'signed', newId());
  if (signedPdfKey === undefined) throw new Error('Missing signed PDF');
  const blob = target.deps.ports.blob;
  const fileId = newId();
  const sha256 = 'a'.repeat(64);
  await database.db.insert(files).values({
    id: fileId,
    ownerUserId: owner.id,
    kind: 'document',
    storageKey: signedPdfKey,
    contentType: 'application/pdf',
    sizeBytes: (await blob.head(signedPdfKey))?.sizeBytes ?? 0,
    uploadedAt: new Date(),
    sha256,
  });
  await database.db
    .update(contracts)
    .set({
      status: 'signed',
      signedAt: new Date(),
      signedFileId: fileId,
      signedSha256: sha256,
    })
    .where(eq(contracts.esignReference, ref));
  const candidate = `document/contracts/${newId()}-signed.pdf`;
  await database.db.insert(fakePdfArtifacts).values({
    storageKey: candidate,
    envelopeRef: ref,
    uploadUntil: new Date(),
    nextCleanupAt: new Date(),
    canPromote: true,
    retryDelete: true,
  });
  await blob.put(candidate, new Uint8Array([1]), 'application/pdf');
  await erase(database.db, owner.id);
  vi.spyOn(blob, 'delete').mockImplementationOnce(async (key) => {
    expect(key).toBe(candidate);
    throw new Error('storage down');
  });
  await expect(esign.cleanup(operationId, { retainPdfKey: signedPdfKey })).rejects.toThrow(
    'storage down',
  );
  expect(await blob.head(candidate)).toBeDefined();
  await esign.cleanup(operationId, { retainPdfKey: signedPdfKey });
  expect(await blob.head(candidate)).toBeUndefined();
  expect(await blob.head(signedPdfKey)).toBeDefined();
  const [contract] = await database.db
    .select({ id: contracts.id })
    .from(contracts)
    .where(eq(contracts.esignReference, ref));
  if (contract === undefined) throw new Error('Missing signed contract');
  const released = await database.db.transaction((tx) =>
    eraseExpertPersonalData(tx, owner.id, {
      actorUserId: null,
      keepSignedContracts: false,
      approvedSignedContractIds: [contract.id],
    }),
  );
  expect(released.storageKeys).not.toContain(signedPdfKey);
  await esign.cleanup(operationId, { retainPdfKey: null });
  expect(await blob.head(signedPdfKey)).toBeDefined();
  expect(
    await database.db.select().from(fakeOperations).where(eq(fakeOperations.ref, ref)),
  ).toEqual([{ ref }]);
});

it('serializes conflicting creates for two owners on the same opaque operation', async () => {
  const [owner, other] = await Promise.all([
    insertUser(database.db, 'expert'),
    insertUser(database.db, 'expert'),
  ]);
  const operationId = newId();
  const create = (db: Db, expertId: string) =>
    adapters(db).identity.createSession({
      operationId,
      expertId,
      returnUrl: RETURN_URL,
    });
  await lockRace(database, {
    first: (db) => create(db, owner.id),
    second: (db) =>
      expect(create(db, other.id)).rejects.toMatchObject({
        reason: 'request_id_reused',
      }),
    waitsOn: /insert into "fake_operations"/i,
  });
});

it('keeps a failed PDF attempt pending and returns a generic error', async () => {
  const output: string[] = [];
  const app = createTestApp(database.db, {
    log: createLogger('api', { write: (message) => output.push(message) }),
  });
  const owner = await signedIn('expert', app);
  const ref = await startContract(owner.id, app);
  const answerId = newId();
  const canary = 'private signer and storage details';
  const storageError = Object.assign(new Error(canary), { code: 'ETIMEDOUT' });
  const upload = vi.spyOn(app.deps.ports.blob, 'put').mockRejectedValueOnce(storageError);
  try {
    const sign = () =>
      owner.browser.mutate('expert', 'fakeProviders.esign.sign', {
        ref,
        answerId,
        signature: SIGNER.name,
      });
    const failed = await sign();
    expect(failed).toMatchObject({
      status: 503,
      error: { data: { reason: 'provider_unavailable' } },
    });
    expect(failed.raw).not.toContain(canary);
    expect(failed.raw).not.toContain('ETIMEDOUT');
    const logs = output.join('');
    // Swarm M6: the class, message and frames are logged; the canary in the cause is not.
    expect(logs).toContain(
      '"err":{"name":"AppError","message":"The provider is temporarily unavailable."',
    );
    expect(logs).toMatch(/"cause":\{"name":"Error","code":"ETIMEDOUT","stack":\[/);
    expect(logs).not.toContain(canary);
    expect(
      (await owner.browser.query('expert', 'fakeProviders.esign.status', { ref })).data,
    ).toEqual({ status: 'sent', returnUrl: RETURN_URL });
    const saved = await sign();
    expect(saved.data).toEqual({ status: 'signed', returnUrl: RETURN_URL });
    expect((await sign()).data).toEqual(saved.data);
    expect(upload).toHaveBeenCalledTimes(2);
  } finally {
    upload.mockRestore();
  }
});

it('expires unlinked provider state without letting a late create reuse the operation', async () => {
  const { db } = database;
  const owner = await insertUser(db, 'expert');
  const { identity } = adapters(db);
  const input = { operationId: newId(), expertId: owner.id, returnUrl: RETURN_URL };
  const { providerRef } = await identity.createSession(input);
  await db
    .update(fakeProviderStates)
    .set({ createdAt: sql`now() - interval '91 days'` })
    .where(eq(fakeProviderStates.ref, providerRef));
  await cleanupTasks.cleanUp(db);
  expect(await identity.getSession(providerRef)).toBeUndefined();
  await expect(identity.createSession(input)).rejects.toMatchObject({
    name: 'FakeStateUnavailable',
  });
});

it.each(FILE_KINDS)(
  'serves held %s PDFs only through contract review after erasure and stops after release',
  async (kind) => {
    const { db } = database;
    const owner = await signedIn('expert');
    const ops = await signedIn('ops');
    const contractId = await makeContract(owner.id);
    const fileId = newId();
    const bytes = smallPdf();
    const key = `document/contracts/${newId()}.pdf`;
    const hash = createHash('sha256').update(bytes).digest('hex');
    await target.deps.ports.blob.put(key, bytes, PDF);
    await db.insert(files).values({
      id: fileId,
      ownerUserId: owner.id,
      kind,
      storageKey: key,
      contentType: PDF,
      sizeBytes: bytes.length,
      sha256: hash,
      uploadedAt: new Date(),
      checkedAt: kind === 'document' || kind === 'cv' ? new Date() : null,
    });
    await db
      .update(contracts)
      .set({ status: 'signed', signedAt: new Date(), signedFileId: fileId, signedSha256: hash })
      .where(eq(contracts.id, contractId));
    const view = (actor: typeof ops, role: UserRole) =>
      actor.browser.mutate<{ url: string }>(role, 'files.viewContractPdf', { contractId });
    expect((await ops.browser.mutate('ops', 'files.createViewUrl', { fileId })).status).toBe(404);
    expect((await owner.browser.mutate('expert', 'files.viewCvOriginal', { fileId })).status).toBe(
      404,
    );
    expect((await view(owner, 'expert')).status).toBe(200);
    await erase(db, owner.id);
    expect((await view(owner, 'expert')).status).toBe(401);
    const opened = await view(ops, 'ops');
    expect(opened.status).toBe(200);
    const url = opened.data?.url;
    if (url === undefined) throw new Error('Missing download URL');
    expect(await target.deps.ports.blob.get(new URL(url).pathname.slice(1))).toEqual(
      Uint8Array.from(bytes),
    );
    const audits = await db
      .select()
      .from(events)
      .where(and(eq(events.subjectId, fileId), eq(events.type, 'file.viewed')));
    expect(audits.map(({ payload }) => payload)).toContainEqual({
      fileId,
      purpose: 'contract_review',
    });
    await db.transaction((tx) =>
      eraseExpertPersonalData(tx, owner.id, {
        actorUserId: null,
        keepSignedContracts: false,
        approvedSignedContractIds: [contractId],
      }),
    );
    expect((await view(ops, 'ops')).status).toBe(404);
  },
);

it.each(['explicit', 'worker'] as const)(
  'prevents an expired %s PDF claimant from deleting or releasing a replacement claim',
  async (first) => {
    const { db } = database;
    const owner = await insertUser(db, 'expert');
    const ref = await startContract(owner.id);
    const esign = adapters(db).esign;
    const { signedPdfKey: key } = await esign.resolve(ref, 'signed', newId());
    if (key === undefined) throw new Error('Missing signed PDF');
    await erase(db, owner.id);
    const blob = target.deps.ports.blob;
    const oldHead = latch();
    const newHead = latch();
    const resumeOld = latch();
    const resumeNew = latch();
    const head = blob.head.bind(blob);
    const remove = vi.spyOn(blob, 'delete');
    let targetHeads = 0;
    vi.spyOn(blob, 'head').mockImplementation(async (storageKey, signal) => {
      if (storageKey === key) {
        targetHeads++;
        if (targetHeads === 1) {
          oldHead.resolve();
          await resumeOld.promise;
        } else if (targetHeads === 2) {
          newHead.resolve();
          await resumeNew.promise;
        }
      }
      return head(storageKey, signal);
    });
    const expire = () =>
      db
        .update(fakePdfArtifacts)
        .set({ nextCleanupAt: new Date(0) })
        .where(eq(fakePdfArtifacts.storageKey, key));
    const runWorker = () => cleanupTasks.cleanUpFakePdfs(db, blob, new AbortController().signal);
    await expire();
    const original =
      first === 'explicit'
        ? esign.cleanup(ref.slice('fake-env-'.length), { retainPdfKey: null })
        : runWorker();
    let replacement: Promise<number> | undefined;
    try {
      await Promise.race([oldHead.promise, original]);
      expect(targetHeads).toBe(1);
      await expire();
      replacement = runWorker();
      await Promise.race([newHead.promise, replacement]);
      expect(targetHeads).toBe(2);
      const readClaim = () =>
        db.select().from(fakePdfArtifacts).where(eq(fakePdfArtifacts.storageKey, key));
      const newerClaim = await readClaim();
      resumeOld.resolve();
      await original;
      expect(await readClaim()).toEqual(newerClaim);
      expect(remove.mock.calls.filter(([deleted]) => deleted === key)).toEqual([]);
    } finally {
      resumeOld.resolve();
      resumeNew.resolve();
      await Promise.all([original, replacement]);
    }
    expect(await blob.head(key)).toBeUndefined();
    expect(remove.mock.calls.filter(([deleted]) => deleted === key)).toEqual([
      [key, expect.any(AbortSignal)],
    ]);
  },
);

it('checks the PDF claim token on every acknowledgement and extension', async () => {
  const { db } = database;
  const owner = await insertUser(db, 'expert');
  const ref = await startContract(owner.id);
  const result = await adapters(db).esign.resolve(ref, 'signed', newId());
  const key = result.signedPdfKey;
  if (key === undefined) throw new Error('Missing PDF');
  const store = new PgFakeStateStore(db);
  const [old] = await store.cleanup(ref, null);
  if (old === undefined) throw new Error('Missing original claim');
  expect(await store.cleanup(ref, null)).toEqual([]);
  const expire = () =>
    db
      .update(fakePdfArtifacts)
      .set({ nextCleanupAt: new Date(0) })
      .where(eq(fakePdfArtifacts.storageKey, key));
  await expire();
  expect(await store.extendArtifactClaim(old)).toBe(false);
  const [replacement] = await store.cleanup(ref, null);
  if (replacement === undefined) throw new Error('Missing replacement claim');
  expect(replacement.token).not.toBe(old.token);
  const read = () => db.select().from(fakePdfArtifacts).where(eq(fakePdfArtifacts.storageKey, key));
  const before = await read();
  expect(await store.extendArtifactClaim(old)).toBe(false);
  await store.releaseArtifact(old, false);
  await store.releaseArtifact(old);
  expect(await read()).toEqual(before);
  expect(await store.extendArtifactClaim(replacement)).toBe(true);
  await store.releaseArtifact(replacement, false);
  const [released] = await read();
  expect(released?.cleanupToken).toBeNull();
});

it.each([
  ['erase', 'mutation-first'],
  ['erase', 'view-first'],
  ['release', 'mutation-first'],
  ['release', 'view-first'],
] as const)(
  'orders HTTP contract review and %s (%s) under the signer lock',
  async (action, order) => {
    const { db } = database;
    const owner = await insertUser(db, 'expert');
    const ops = await signedIn('ops');
    const contractId = await makeContract(owner.id);
    const fileId = newId();
    await db.insert(files).values({
      id: fileId,
      ownerUserId: owner.id,
      kind: 'document',
      storageKey: `document/contracts/${fileId}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 20,
      uploadedAt: new Date(),
      checkedAt: new Date(),
    });
    await db
      .update(contracts)
      .set({ status: 'signed', signedAt: new Date(), signedFileId: fileId })
      .where(eq(contracts.id, contractId));
    if (action === 'release') await erase(db, owner.id);
    const mutation = (db: Db) =>
      db.transaction((tx) =>
        eraseExpertPersonalData(
          tx,
          owner.id,
          action === 'erase'
            ? { actorUserId: null }
            : {
                actorUserId: null,
                keepSignedContracts: false,
                approvedSignedContractIds: [contractId],
              },
        ),
      );
    const read = (db: Db) =>
      withTestReplica(db, ops.browser, (browser) =>
        browser.mutate('ops', 'files.viewContractPdf', { contractId }),
      );
    const result =
      order === 'mutation-first'
        ? (
            await lockRace(database, {
              first: mutation,
              second: read,
              pauseAfter: userForUpdate,
              userId: owner.id,
              waitsOn: /select .* from "users" .* for share$/i,
            })
          )[1]
        : (
            await lockRace(database, {
              first: read,
              second: mutation,
              pauseAfter: /select .* from "contracts" .* for share$/i,
              waitsOn: userForUpdate,
            })
          )[0];
    const denied = action === 'release' && order === 'mutation-first';
    expect(result.status).toBe(denied ? 404 : 200);
    const audits = await db
      .select()
      .from(events)
      .where(and(eq(events.subjectId, fileId), eq(events.type, 'file.viewed')));
    expect(audits.map(({ payload }) => payload)).toEqual(
      denied ? [] : [{ fileId, purpose: 'contract_review' }],
    );
  },
);

it.each(['profile', 'contract', 'file'] as const)(
  'locks the %s row at its own HTTP contract authorization step',
  async (row) => {
    const { db } = database;
    const owner = await insertUser(db, 'expert');
    const ops = await signedIn('ops');
    const contractId = await makeContract(owner.id);
    const fileId = newId();
    await db.insert(files).values({
      id: fileId,
      ownerUserId: owner.id,
      kind: 'contract',
      storageKey: `document/contracts/${fileId}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 20,
      uploadedAt: new Date(),
    });
    await db
      .update(contracts)
      .set({ status: 'signed', signedAt: new Date(), signedFileId: fileId })
      .where(eq(contracts.id, contractId));
    const wait = {
      profile: /select .* from "expert_profiles" .* for key share$/i,
      contract: /select .* from "contracts" .* for share$/i,
      file: /select .* from "files" .* for share$/i,
    };
    const [, result] = await lockRace(database, {
      first: (db) =>
        db.transaction(async (tx) => {
          if (row === 'profile')
            await tx.execute(
              sql`SELECT 1 FROM public.expert_profiles WHERE user_id = ${owner.id}::uuid FOR UPDATE`,
            );
          if (row === 'contract')
            await tx
              .select({ id: contracts.id })
              .from(contracts)
              .where(eq(contracts.id, contractId))
              .for('no key update');
          if (row === 'file')
            await tx
              .select({ id: files.id })
              .from(files)
              .where(eq(files.id, fileId))
              .for('no key update');
        }),
      second: (db) =>
        withTestReplica(db, ops.browser, (browser) =>
          browser.mutate('ops', 'files.viewContractPdf', { contractId }),
        ),
      inspectWhileBlocked: async (tx) => {
        if (row === 'profile') {
          // An audit's later FK prelock can mask a missing profile prelock.
          // The reader must still be ahead of both the contract and file here.
          await tx.execute(
            sql`SELECT 1 FROM public.contracts WHERE id = ${contractId}::uuid FOR NO KEY UPDATE NOWAIT`,
          );
        }
      },
      waitsOn: wait[row],
    });
    expect(result.status).toBe(200);
  },
);

describe('an expert opening their own signed PDF', () => {
  async function signedPdf() {
    const { db } = database;
    const owner = await signedIn('expert');
    const contractId = await makeContract(owner.id);
    const fileId = newId();
    await db.insert(files).values({
      id: fileId,
      ownerUserId: owner.id,
      kind: 'contract',
      storageKey: `document/contracts/${fileId}.pdf`,
      contentType: PDF,
      sizeBytes: 20,
      uploadedAt: new Date(),
    });
    await db
      .update(contracts)
      .set({ status: 'signed', signedAt: new Date(), signedFileId: fileId })
      .where(eq(contracts.id, contractId));
    const views = async () =>
      (
        await db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.subjectId, fileId), eq(events.type, 'file.viewed')))
      ).length;
    return { owner, contractId, views };
  }

  const view = (browser: TestBrowser, role: UserRole, contractId: string) =>
    browser.mutate<{ url: string }>(role, 'files.viewContractPdf', { contractId });
  const setPool = (db: Db | Tx, expertId: string, poolStatus: 'active' | 'paused' | 'blocked') =>
    db.update(expertProfiles).set({ poolStatus }).where(eq(expertProfiles.userId, expertId));

  it('gets no new link while blocked, but ops and paused experts still do', async () => {
    const { owner, contractId, views } = await signedPdf();
    const ops = await signedIn('ops');
    expect((await view(owner.browser, 'expert', contractId)).status).toBe(200);
    await setPool(database.db, owner.id, 'paused');
    expect((await view(owner.browser, 'expert', contractId)).status).toBe(200);
    expect(await views()).toBe(2);

    await setPool(database.db, owner.id, 'blocked');
    const refused = await view(owner.browser, 'expert', contractId);
    expect(refused).toMatchObject({ status: 404, error: { data: { reason: 'file_not_found' } } });
    expect(refused.raw).not.toContain('://');
    expect(await views()).toBe(2);
    expect((await view(ops.browser, 'ops', contractId)).status).toBe(200);
    expect(await views()).toBe(3);

    await setPool(database.db, owner.id, 'active');
    expect((await view(owner.browser, 'expert', contractId)).status).toBe(200);
  });

  // Some writers lock the user first. The profile's own lock must stop any that
  // only update the profile.
  it.each(
    (['blocked', 'suspended', 'blocked without a user lock'] as const).flatMap((to) =>
      (['change', 'view'] as const).map((winner) => ({ to, winner })),
    ),
  )('is decided by the last check: $to, when the $winner locks first', async ({ to, winner }) => {
    const { owner, contractId, views } = await signedPdf();
    const profileOnly = to === 'blocked without a user lock';
    const change = (db: Db) =>
      db.transaction(async (tx) => {
        if (!profileOnly) await lockExpertForPersonalData(tx, owner.id);
        if (to === 'suspended') {
          await tx.update(users).set({ status: to }).where(eq(users.id, owner.id));
        } else {
          await setPool(tx, owner.id, 'blocked');
        }
      });
    const read = (db: Db) =>
      withTestReplica(db, owner.browser, (browser) => view(browser, 'expert', contractId));
    const profileForShare = /select .* from "expert_profiles" .* for share$/i;
    const [first, second] = await lockRace<unknown, unknown>(
      database,
      winner === 'change'
        ? {
            first: change,
            second: read,
            waitsOn: profileOnly ? profileForShare : /select .* from "users" .* for share$/i,
          }
        : {
            first: read,
            pauseAfter: profileForShare,
            second: change,
            waitsOn: profileOnly ? /^update "expert_profiles"/i : userForUpdate,
          },
    );
    const result = (winner === 'change' ? second : first) as { status: number };
    expect(result.status).toBe(winner === 'change' ? 404 : 200);
    expect(await views()).toBe(winner === 'change' ? 0 : 1);
  });
});

it('refuses to put a hold on a staging object, even through direct SQL', async () => {
  const { db } = database;
  const owner = await signedIn('expert');
  const reserved = await owner.browser.mutate<{ fileId: string }>('expert', 'files.requestUpload', {
    purpose: 'document',
    contentType: 'application/pdf',
    bytes: 20,
  });
  const fileId = reserved.data?.fileId;
  if (fileId === undefined) throw new Error('Missing staged file');
  const contractId = await makeContract(owner.id);
  await expect(
    db
      .update(contracts)
      .set({
        status: 'signed',
        signedAt: new Date(),
        signedFileId: fileId,
      })
      .where(eq(contracts.id, contractId)),
  ).rejects.toMatchObject({
    cause: { constraint_name: 'contracts_signed_file_available' },
  });
  await expect(
    db
      .update(files)
      .set({
        uploadedAt: new Date(),
        checkedAt: new Date(),
      })
      .where(eq(files.id, fileId)),
  ).rejects.toMatchObject({
    cause: { constraint_name: 'files_staging_key_reserved' },
  });
});

it('makes a PDF delete already in flight when its claim expires harmless', async () => {
  const { db } = database;
  const owner = await insertUser(db, 'expert');
  const ref = await startContract(owner.id);
  const esign = adapters(db).esign;
  const { signedPdfKey: key } = await esign.resolve(ref, 'signed', newId());
  if (key === undefined) throw new Error('Missing signed PDF');
  await erase(db, owner.id);
  const blob = target.deps.ports.blob;
  const unrelated = `document/contracts/${newId()}-signed.pdf`;
  await blob.put(unrelated, Buffer.from('another object'), 'application/pdf');
  const started = latch();
  const resume = latch();
  const remove = blob.delete.bind(blob);
  const deletion = vi.spyOn(blob, 'delete').mockImplementationOnce(async (objectKey) => {
    expect(objectKey).toBe(key);
    started.resolve();
    await resume.promise;
    await remove(objectKey);
  });
  const original = esign.cleanup(ref.slice('fake-env-'.length), { retainPdfKey: null });
  try {
    await Promise.race([started.promise, original]);
    expect(deletion).toHaveBeenCalledWith(key);
    await db
      .update(fakePdfArtifacts)
      .set({ nextCleanupAt: new Date(0) })
      .where(eq(fakePdfArtifacts.storageKey, key));
    await cleanupTasks.cleanUpFakePdfs(db, blob, new AbortController().signal);
    expect(await blob.head(key)).toBeUndefined();
    expect(
      await db.select().from(fakePdfArtifacts).where(eq(fakePdfArtifacts.storageKey, key)),
    ).toEqual([]);
  } finally {
    resume.resolve();
    await original;
  }
  expect(await blob.head(key)).toBeUndefined();
  expect(await blob.head(unrelated)).toMatchObject({ sizeBytes: 14 });
  expect(deletion.mock.calls.filter(([deleted]) => deleted === key)).toEqual([
    [key],
    [key, expect.any(AbortSignal)],
  ]);
});

it('records a settled PDF write without taking another operation’s lease or ending a stale probe', async () => {
  const { db } = database;
  const owner = await insertUser(db, 'expert');
  const ref = await startContract(owner.id);
  const store = new PgFakeStateStore(db);
  const key = `document/contracts/${newId()}-signed.pdf`;
  expect(await store.reserveArtifact(ref, key)).toBe(true);
  const [claim] = await store.cleanup(ref, null);
  if (claim === undefined) throw new Error('Missing PDF claim');
  expect(claim.unknownPut).toBe(true);
  const read = async () =>
    (await db.select().from(fakePdfArtifacts).where(eq(fakePdfArtifacts.storageKey, key)))[0];
  const before = await read();
  expect(await store.abandonArtifact(`fake-env-${newId()}`, key, true)).toBeNull();
  expect(await read()).toEqual(before);
  expect(await store.abandonArtifact(ref, key, true)).toBeNull();
  expect(await read()).toEqual({ ...before, retryDelete: false });
  await store.releaseArtifact(claim);
  const next = await read();
  expect(next).toMatchObject({
    retryDelete: false,
    cleanupToken: null,
    nextCleanupAt: expect.any(Date),
  });
  const [final] = await store.cleanup(ref, null);
  if (final === undefined) throw new Error('Missing settled PDF claim');
  expect(final.unknownPut).toBe(false);
  await store.releaseArtifact(final);
  expect(await read()).toBeUndefined();
});
