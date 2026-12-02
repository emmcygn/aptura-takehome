import { events, expertProfiles, files, jobs, rateLimits, sessions } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ACCOUNT_HEADER } from './core/http/site.js';
import { appRouter } from './router.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from './testing/app.js';
import { useTestDatabase } from './testing/database.js';

const database = useTestDatabase();
let target: TestApp;

beforeAll(() => {
  // Flagged procedures on too, so every route in the typed router is checked.
  target = createTestApp(database.db, { env: { OUTREACH_SEQUENCES: 'on' } });
});
afterAll(() => target.app.close());

const details = {
  legalName: 'Person A',
  phone: '+442079460123',
  countryCode: 'GB',
  timezone: 'Europe/London',
  linkedinUrl: null,
  weeklyHoursAvailable: 20,
  hourlyRate: null,
};

/** Person B is signed in. Person A's page sends a request with B's cookie. */
async function mixedUp(role: 'expert' | 'ops') {
  const a = await insertAccount(database.db, role);
  const b = await insertAccount(database.db, role);
  const browser = new TestBrowser(target);
  expect((await browser.signIn(role, b.email)).status).toBe(200);
  return { a, b, browser };
}

const saved = async (userId: string) => ({
  profile: await database.db.select().from(expertProfiles).where(eq(expertProfiles.userId, userId)),
  files: await database.db.select().from(files).where(eq(files.ownerUserId, userId)),
  jobs: await database.db.select().from(jobs).orderBy(jobs.id),
  events: await database.db.select().from(events).orderBy(events.id),
  limits: await database.db.select().from(rateLimits).orderBy(rateLimits.keyHash),
  // Being refused doesn't renew the session either.
  sessions: await database.db.select().from(sessions).orderBy(sessions.id),
});

const CHANGED = { status: 409, error: { data: { reason: 'session_changed' } } };

it("never saves one person's details to another person's profile", async () => {
  const { a, b, browser } = await mixedUp('expert');
  const before = await saved(b.id);
  const save = (accountId: string) =>
    browser.mutate('expert', 'experts.saveMyDetails', details, { [ACCOUNT_HEADER]: accountId });

  const refused = await save(a.id);
  expect(refused).toMatchObject(CHANGED);
  expect(refused.raw).not.toContain(a.id);
  expect(refused.raw).not.toContain(b.id);
  expect(await saved(b.id)).toEqual(before);

  // Their own page still works.
  expect((await save(b.id)).status).toBe(200);
  expect((await saved(b.id)).profile).toMatchObject([{ legalName: 'Person A' }]);
});

it.each(['expert', 'ops'] as const)(
  'refuses every private %s route before it does anything',
  async (role) => {
    const { a, b, browser } = await mixedUp(role);
    const before = await saved(b.id);
    const refused: string[] = [];
    const others: Record<string, string> = {};
    for (const [path, procedure] of Object.entries(appRouter._def.procedures)) {
      // These start, end or check a sign-in, so there may be no account yet.
      if (path.startsWith('auth.')) continue;
      // The public unsubscribe link in outreach emails needs no account.
      if (path === 'outreach.unsubscribe') continue;
      // Public: the topic unsubscribe link in expert emails, and which providers are stand-ins.
      if (path === 'notifications.unsubscribeTopic' || path === 'system.providerModes') continue;
      const { type } = (procedure as { _def: { type: string } })._def;
      const call = type === 'query' ? browser.query.bind(browser) : browser.mutate.bind(browser);
      // An empty input is wrong for most routes. The account is checked first.
      const reply = await call(role, path, {}, { [ACCOUNT_HEADER]: a.id });
      const reason = reply.error?.data.reason ?? `status ${reply.status}`;
      if (reason === 'session_changed') refused.push(path);
      else others[path] = reason;
    }
    expect(others).toEqual({});
    expect(refused).toEqual(
      expect.arrayContaining(
        role === 'expert'
          ? [
              'applications.start',
              'applications.submit',
              'applications.withdraw',
              'assessments.delivery.saveAnswers',
              'assessments.delivery.submit',
              'experts.attachCv',
              'experts.saveMyDetails',
              'files.confirmUpload',
              'files.requestUpload',
              'files.viewContractPdf',
              'onboarding.respondToOffer',
              'onboarding.startContract',
              'onboarding.startIdentity',
            ]
          : [
              'applications.pass',
              'jobs.create',
              'jobs.publish',
              'onboarding.sendOffer',
              'files.viewContractPdf',
            ],
      ),
    );
    expect(await saved(b.id)).toEqual(before);
  },
);
