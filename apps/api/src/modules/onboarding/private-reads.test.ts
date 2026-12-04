import {
  agreementAddenda,
  applications,
  eraseExpertPersonalData,
  expertProfiles,
  offers,
  projectConsents,
  projects,
  users,
  type Db,
  type PoolStatus,
  type UserStatus,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  makeApplication,
  makeJob,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { readMyOffers, respondToOffer, sendOffer, type MyOffer } from './offers.js';

const database = useTestDatabase();
let target: TestApp;

beforeAll(() => {
  target = createTestApp(database.db);
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => target.app.close());

const MESSAGE = 'Private message for this expert';
const PROJECT = 'Private project name';
/** The title `makeJob` gives every job. */
const JOB = 'Data engineer';
const refusal = {
  code: 'FORBIDDEN',
  reason: 'account_blocked',
  message:
    'Your account cannot see this right now. experts@aptura.example is a demo placeholder and is not monitored.',
};

const setPool = (id: string, poolStatus: PoolStatus) =>
  database.db.update(expertProfiles).set({ poolStatus }).where(eq(expertProfiles.userId, id));
const setStatus = (id: string, status: UserStatus) =>
  database.db.update(users).set({ status }).where(eq(users.id, id));

const offerServices = () => ({
  lifecycle: target.deps.seams.applicationLifecycle,
  agreements: target.deps.seams.projectAgreements,
  termsChanged: target.deps.seams.offerTermsChanged,
});

/** A signed-in expert with one open project offer. */
async function expertWithOffer() {
  const { db } = database;
  const services = offerServices();
  const ops = await insertAccount(db, 'ops');
  const expert = await insertAccount(db, 'expert');
  const project = await makeProject(db, ops.id);
  await db
    .update(projects)
    .set({ status: 'active', name: PROJECT })
    .where(eq(projects.id, project.id));
  const job = await makeJob(db, ops.id, project.id);
  const application = await makeApplication(db, expert.id, job.id);
  await db
    .update(applications)
    .set({ status: 'passed', submittedAt: new Date() })
    .where(eq(applications.id, application.id));
  const { offerId } = await sendOffer(db, services, {
    opsId: ops.id,
    applicationId: application.id,
    terms: {
      rateMinor: 7_654,
      currency: 'GBP',
      rateUnit: 'hour',
      hoursPerWeek: 10,
      startsOn: null,
      message: MESSAGE,
      expiresInDays: 7,
    },
  });
  const browser = new TestBrowser(target);
  expect((await browser.signIn('expert', expert.email)).status).toBe(200);
  return { application, browser, expert, offerId };
}

/** The same expert after accepting, with the saved text and consent. */
async function expertWithAgreement() {
  const { db } = database;
  const { browser, expert, offerId } = await expertWithOffer();
  const [shown] = await readMyOffers(db, target.deps.seams.projectAgreements, expert.id);
  if (shown?.agreement == null) throw new Error('The open offer has no agreement');
  await respondToOffer(db, offerServices(), {
    expertId: expert.id,
    offerId,
    response: 'accept',
    requirementsRevision: shown.agreement.requirementsRevision,
    agreementHash: shown.agreement.agreementHash,
  });
  return { browser, expert };
}

const routes = ['onboarding.myOffers', 'staffing.myConsents'] as const;
type Browser = Awaited<ReturnType<typeof expertWithAgreement>>['browser'];

async function expectAllowed(browser: Browser, route: (typeof routes)[number]) {
  const result = await browser.query<unknown[]>('expert', route);
  expect(result.status).toBe(200);
  expect(result.data).toHaveLength(1);
  // The same text must be missing from a refusal.
  expect(result.raw).toContain(PROJECT);
  expect(result.raw).toContain('76.54');
}

async function expectRefused(browser: Browser, route: (typeof routes)[number]) {
  const result = await browser.query('expert', route);
  expect(result).toMatchObject({
    status: 403,
    data: undefined,
    error: { message: refusal.message, data: { reason: refusal.reason } },
  });
  for (const secret of [MESSAGE, PROJECT, JOB, '76.54', '7654', 'terms', 'agreedText']) {
    expect(result.raw).not.toContain(secret);
  }
}

describe.each(routes)('%s over HTTP', (route) => {
  it('refuses a blocked expert with no private details, then allows them once active', async () => {
    const { browser, expert } = await expertWithAgreement();
    await expectAllowed(browser, route);
    await setPool(expert.id, 'blocked');
    await expectRefused(browser, route);
    await setPool(expert.id, 'active');
    await expectAllowed(browser, route);
  });

  it('still allows a paused expert', async () => {
    const { browser, expert } = await expertWithAgreement();
    await setPool(expert.id, 'paused');
    await expectAllowed(browser, route);
  });

  it.each([
    ['suspended', (id: string) => setStatus(id, 'suspended')],
    ['deactivated', (id: string) => setStatus(id, 'deactivated')],
    ['blocked', (id: string) => setPool(id, 'blocked')],
  ] as const)(
    'refuses an expert %s after the session check but before the snapshot',
    async (_change, change) => {
      const { browser, expert } = await expertWithAgreement();
      const { db } = database;
      const transaction = db.transaction.bind(db);
      let changed = 0;
      vi.spyOn(db, 'transaction').mockImplementation(async (run, config) => {
        // Only these reads use a read-only snapshot. It starts after this change commits.
        if (config?.accessMode === 'read only' && changed === 0) {
          changed += 1;
          await change(expert.id);
        }
        return transaction(run, config);
      });
      await expectRefused(browser, route);
      expect(changed).toBe(1);
    },
  );
});

describe('a blocked expert answering an offer over HTTP', () => {
  it('can decline an offer they already had open, but cannot accept it or read it', async () => {
    const { db } = database;
    const { application, browser, expert, offerId } = await expertWithOffer();
    // Like a page that was already open. Once blocked, this can't be read again.
    const [shown] = (await browser.query<MyOffer[]>('expert', 'onboarding.myOffers')).data ?? [];
    if (shown?.agreement == null) throw new Error('The open offer has no agreement');
    const { requirementsRevision, agreementHash } = shown.agreement;
    const answer = (input: object) =>
      browser.mutate('expert', 'onboarding.respondToOffer', {
        offerId,
        requirementsRevision,
        ...input,
      });
    const saved = async () => ({
      offers: await db.select().from(offers).where(eq(offers.applicationId, application.id)),
      applications: await db.select().from(applications).where(eq(applications.id, application.id)),
      consents: await db
        .select()
        .from(projectConsents)
        .where(eq(projectConsents.expertId, expert.id)),
      addenda: await db
        .select()
        .from(agreementAddenda)
        .where(eq(agreementAddenda.expertId, expert.id)),
    });
    await setPool(expert.id, 'blocked');
    for (const route of routes) await expectRefused(browser, route);

    const before = await saved();
    const accept = await answer({ response: 'accept', agreementHash });
    expect(accept).toMatchObject({ status: 403, error: { data: { reason: 'account_blocked' } } });
    for (const secret of [MESSAGE, PROJECT, JOB, '76.54', '7654']) {
      expect(accept.raw).not.toContain(secret);
    }
    expect(await saved()).toEqual(before);

    const decline = await answer({ response: 'decline' });
    expect(decline.status).toBe(200);
    // The whole reply, so it can't include anything else.
    expect(JSON.parse(decline.raw)).toEqual({ result: { data: { status: 'declined' } } });
    expect(await saved()).toMatchObject({
      offers: [{ id: offerId, status: 'declined' }],
      applications: [{ status: 'declined' }],
      consents: [],
      addenda: [],
    });
    for (const route of routes) await expectRefused(browser, route);
  });
});

// `readMyConsents` and `readMyAssignments`, called directly, are tested in
// staffing/private-reads.test.ts.
describe('the reads, called directly', () => {
  const reads: [string, (db: Db, expertId: string) => Promise<unknown[]>][] = [
    [
      'readMyOffers',
      (db, expertId) => readMyOffers(db, target.deps.seams.projectAgreements, expertId),
    ],
  ];

  it.each(
    reads.flatMap(([name, read]) =>
      (['suspended', 'deactivated'] as const).map((status) => ({ name, read, status })),
    ),
  )('$name refuses a $status expert', async ({ read, status }) => {
    const { expert } = await expertWithAgreement();
    expect(await read(database.db, expert.id)).toHaveLength(1);
    await setStatus(expert.id, status);
    await expect(read(database.db, expert.id)).rejects.toMatchObject(refusal);
  });

  it.each(reads)(
    '%s refuses an erased expert, and never returns an empty list',
    async (_, read) => {
      const { expert } = await expertWithAgreement();
      expect(await read(database.db, expert.id)).toHaveLength(1);
      await database.db.transaction(
        (tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }),
        { isolationLevel: 'read committed' },
      );
      await expect(read(database.db, expert.id)).rejects.toMatchObject(refusal);
    },
  );
});

describe('staffing.myAssignments', () => {
  it('refuses a blocked expert over HTTP, then allows them once active', async () => {
    const { browser, expert } = await expertWithAgreement();
    const read = () => browser.query<{ items: unknown[] }>('expert', 'staffing.myAssignments', {});
    expect(await read()).toMatchObject({ status: 200, data: { items: [] } });
    await setPool(expert.id, 'blocked');
    expect(await read()).toMatchObject({
      status: 403,
      data: undefined,
      error: { message: refusal.message, data: { reason: refusal.reason } },
    });
    await setPool(expert.id, 'active');
    expect(await read()).toMatchObject({ status: 200, data: { items: [] } });
  });

  it('still allows a paused expert', async () => {
    const { browser, expert } = await expertWithAgreement();
    await setPool(expert.id, 'paused');
    expect(await browser.query('expert', 'staffing.myAssignments', {})).toMatchObject({
      status: 200,
      data: { items: [] },
    });
  });
});
