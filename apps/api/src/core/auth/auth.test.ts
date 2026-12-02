import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from '@aptura/domain';
import { createHash } from 'node:crypto';
import {
  eraseExpertPersonalData,
  events,
  expertProfiles,
  rateLimits,
  sessions,
  users,
  type Db,
  type UserRole,
} from '@aptura/db';
import { verify } from '@node-rs/argon2';
import type * as Argon2 from '@node-rs/argon2';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTestApp,
  insertAccount,
  TEST_PASSWORD,
  TestBrowser,
  type TestApp,
  withTestReplica,
} from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { latch, lockRace, userForUpdate } from '../../testing/lock-race.js';
import type { Site } from '../http/site.js';
import { consumeRateLimit } from '../rate-limit.js';
import { verifyPassword } from './passwords.js';

vi.mock('@node-rs/argon2', async (importOriginal) => {
  const actual = await importOriginal<typeof Argon2>();
  return { ...actual, verify: vi.fn(actual.verify) };
});

const database = useTestDatabase();
const PRODUCTION = {
  NODE_ENV: 'production',
  EXPERT_APP_URL: 'https://experts.aptura.test',
  OPS_APP_URL: 'https://ops.aptura.test',
} as const;
const PROJECT = { projectId: '01936f3e-7b1a-7c3d-8e4f-0123456789ab' };

let dev: TestApp;
let prod: TestApp;
let count = 0;

beforeEach(async () => {
  dev = createTestApp(database.db);
  prod = createTestApp(database.db, { env: PRODUCTION });
  await database.db.delete(rateLimits);
});

const newAccount = () => {
  count += 1;
  return {
    email: `Person${count}@Example.test`,
    password: TEST_PASSWORD,
    fullName: 'Ada Lovelace',
    termsVersion: CURRENT_TERMS_VERSION,
    privacyVersion: CURRENT_PRIVACY_VERSION,
  };
};

/** Calls one procedure per role. Both exist, so only access decides the answer. */
const callExpertOnly = (browser: TestBrowser, site: Site | null) =>
  browser.query(site, 'fakeProviders.identity.get', { ref: 'fake-idv-none' });
const callOpsOnly = (browser: TestBrowser, site: Site | null) =>
  browser.query(site, 'matching.rank', PROJECT);

describe('sign-up', () => {
  it('creates an expert with one profile, signs them in and records it', async () => {
    const browser = new TestBrowser(dev);
    const account = newAccount();

    const result = await browser.mutate<{ user: { id: string; role: string } }>(
      'expert',
      'auth.signUp',
      account,
    );

    expect(result.status).toBe(200);
    expect(result.data?.user).toMatchObject({ role: 'expert', fullName: 'Ada Lovelace' });
    expect(result.raw).not.toMatch(/password|argon2/i);
    const id = result.data?.user.id ?? '';
    const me = await browser.query('expert', 'auth.me');
    expect(me.data).toMatchObject({ user: { id } });
    const profiles = await database.db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, id));
    expect(profiles).toHaveLength(1);
    const recorded = await database.db.select().from(events).where(eq(events.expertId, id));
    expect(recorded.map((event) => event.type).sort()).toEqual([
      'user.registered',
      'user.signed_in',
    ]);
    // Whole word only: a random ID can contain "ada".
    expect(JSON.stringify(recorded)).not.toMatch(/\bAda\b|Lovelace|Example/i);
  });

  it('records which terms and privacy notice the expert agreed to, and refuses sign-up without them', async () => {
    const browser = new TestBrowser(dev);
    const account = newAccount();
    const result = await browser.mutate<{ user: { id: string } }>('expert', 'auth.signUp', account);
    expect(result.status).toBe(200);
    const id = result.data?.user.id ?? '';
    const registered = await database.db
      .select()
      .from(events)
      .where(and(eq(events.expertId, id), eq(events.type, 'user.registered')));
    expect(registered).toHaveLength(1);
    expect(registered[0]?.payload).toMatchObject({
      role: 'expert',
      termsVersion: CURRENT_TERMS_VERSION,
      privacyVersion: CURRENT_PRIVACY_VERSION,
    });

    const withoutTerms = { ...newAccount(), termsVersion: undefined };
    const missing = await new TestBrowser(dev).mutate('expert', 'auth.signUp', withoutTerms);
    expect(missing.status).toBe(400);
    const unknown = await new TestBrowser(dev).mutate('expert', 'auth.signUp', {
      ...newAccount(),
      privacyVersion: 'privacy_1999_01',
    });
    expect(unknown.status).toBe(400);
  });

  it('reserves the erasure address before an account can claim it', async () => {
    const first = await new TestBrowser(dev).mutate<{ user: { id: string } }>(
      'expert',
      'auth.signUp',
      newAccount(),
    );
    expect(first.status).toBe(200);
    const id = first.data?.user.id;
    if (id === undefined) throw new Error('Missing registered account');
    const erasedEmail = `erased-${id}@erased.invalid`;
    const claimed = await new TestBrowser(dev).mutate('expert', 'auth.signUp', {
      ...newAccount(),
      email: `  ERASED-${id.toUpperCase()}@ErAsEd.InVaLiD  `,
    });
    expect(claimed.status).toBe(400);
    expect(claimed.error?.data).toMatchObject({
      reason: 'invalid_input',
      fieldErrors: { email: ['This value is invalid.'] },
    });
    expect(claimed.raw).not.toContain(id.toUpperCase());
    expect(await database.db.select().from(users).where(eq(users.email, erasedEmail))).toEqual([]);

    await database.db.transaction((tx) => eraseExpertPersonalData(tx, id, { actorUserId: null }));
    const [erased] = await database.db.select().from(users).where(eq(users.id, id));
    expect(erased).toMatchObject({
      email: erasedEmail,
      status: 'deactivated',
      anonymizedAt: expect.any(Date),
    });
  });

  it('stores an argon2id hash', async () => {
    const account = newAccount();
    await new TestBrowser(dev).mutate('expert', 'auth.signUp', account);

    const [user] = await database.db.select().from(users).where(eq(users.email, account.email));
    expect(user?.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });

  it('answers CONFLICT once when two sign-ups with one email race', async () => {
    const account = newAccount();

    const results = await Promise.all(
      [account, { ...account, email: account.email.toLowerCase() }].map((input) =>
        new TestBrowser(dev).mutate('expert', 'auth.signUp', input),
      ),
    );

    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const refused = results.find((result) => result.status === 409);
    expect(refused?.error?.data).toMatchObject({ code: 'CONFLICT', reason: 'email_taken' });
    expect(refused?.setCookies).toEqual([]);
  });

  it('cannot choose a role, and checks its input without repeating it', async () => {
    const browser = new TestBrowser(dev);
    const asOps = await browser.mutate('expert', 'auth.signUp', { ...newAccount(), role: 'ops' });
    const bad = await browser.mutate('expert', 'auth.signUp', {
      email: 'not-an-email',
      password: 'hunter2',
      fullName: ' ',
      termsVersion: CURRENT_TERMS_VERSION,
      privacyVersion: CURRENT_PRIVACY_VERSION,
    });

    expect(asOps.error?.data.reason).toBe('invalid_input');
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.error?.data.fieldErrors ?? {}).sort()).toEqual([
      'email',
      'fullName',
      'password',
    ]);
    expect(bad.raw).not.toContain('hunter2');
  });

  it('is limited per network, whatever the email', async () => {
    const browser = new TestBrowser(dev);
    const statuses: number[] = [];
    await browser.mutate('expert', 'auth.signUp', newAccount());
    // Fill the rest of the window without hashing 29 passwords.
    await database.db.execute(
      sql`UPDATE rate_limits SET hits = array_fill(clock_timestamp(), ARRAY[29])`,
    );
    for (let attempt = 0; attempt < 2; attempt += 1) {
      statuses.push((await browser.mutate('expert', 'auth.signUp', newAccount())).status);
    }

    expect(statuses).toEqual([200, 429]);
  });
});

describe('sign-in and sign-out', () => {
  it('ignores the case of the email', async () => {
    const expert = await insertAccount(database.db, 'expert');

    const result = await new TestBrowser(dev).signIn('expert', expert.email.toUpperCase());

    expect(result.data).toMatchObject({ user: { id: expert.id } });
  });

  it('issues a new token each time, stores only its hash, and ends the old session', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(dev);
    await browser.signIn('expert', expert.email);
    const first = browser.cookies.get('aptura_session_expert') ?? '';
    await browser.signIn('expert', expert.email);
    const second = browser.cookies.get('aptura_session_expert') ?? '';

    expect(first.length).toBeGreaterThanOrEqual(43);
    expect(second).not.toBe(first);
    const rows = await database.db.select().from(sessions).where(eq(sessions.userId, expert.id));
    expect(JSON.stringify(rows)).not.toContain(first);
    const hash = (token: string) => createHash('sha256').update(token).digest('hex');
    expect(rows.find((row) => row.tokenHash === hash(first))?.revokedAt).not.toBeNull();
    expect(rows.find((row) => row.tokenHash === hash(second))?.revokedAt).toBeNull();
  });

  it('never adopts a token that the browser brought along', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(dev);
    browser.cookies.set('aptura_session_expert', 'chosen-by-an-attacker');

    await browser.signIn('expert', expert.email);

    expect(browser.cookies.get('aptura_session_expert')).not.toBe('chosen-by-an-attacker');
  });

  it('revokes the session on the server at sign-out, and can be repeated', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(dev);
    await browser.signIn('expert', expert.email);
    const stolen = new TestBrowser(dev);
    for (const [name, value] of browser.cookies) stolen.cookies.set(name, value);

    expect(await browser.mutate('expert', 'auth.signOut')).toMatchObject({
      status: 200,
      setCookies: [],
    });

    expect(browser.cookies).toEqual(stolen.cookies);
    expect((await stolen.query('expert', 'auth.me')).data).toEqual({ user: null });
    expect((await stolen.mutate('expert', 'auth.signOut')).status).toBe(200);
    const types = await database.db
      .select({ type: events.type })
      .from(events)
      .where(eq(events.expertId, expert.id));
    expect(types.map((row) => row.type).sort()).toEqual(['user.signed_in', 'user.signed_out']);
  });

  it('answers the same for an unknown email, a wrong password, the other role with a wrong password and a suspended account', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const ops = await insertAccount(database.db, 'ops');
    const suspended = await insertAccount(database.db, 'expert');
    await database.db.update(users).set({ status: 'suspended' }).where(eq(users.id, suspended.id));
    const browser = new TestBrowser(dev);

    const answers = [
      await browser.signIn('expert', 'nobody@example.test'),
      await browser.signIn('expert', expert.email, 'wrong password'),
      await browser.signIn('expert', ops.email, 'wrong password'),
      await browser.signIn('ops', expert.email, 'wrong password'),
      await browser.signIn('expert', suspended.email),
    ].map(({ status, error, setCookies }) => ({
      status,
      message: error?.message,
      data: { ...error?.data, requestId: '' },
      setCookies,
    }));

    expect(answers[0]?.status).toBe(401);
    expect(answers[0]?.data).toMatchObject({ reason: 'invalid_credentials' });
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it.each([
    { role: 'ops', site: 'expert', url: PRODUCTION.OPS_APP_URL, app: 'ops' },
    { role: 'expert', site: 'ops', url: PRODUCTION.EXPERT_APP_URL, app: 'expert' },
  ] as const)(
    'points an $role account with the right password to the $app app, without signing in',
    async ({ role, site, url, app }) => {
      const user = await insertAccount(database.db, role);
      const { status, error, setCookies } = await new TestBrowser(prod).signIn(site, user.email);

      expect(status).toBe(403);
      expect(error?.message).toBe(`This is an ${app} account. Sign in at the ${app} app.`);
      expect(error?.data).toMatchObject({ reason: 'other_app_account', link: url });
      expect(setCookies).toEqual([]);
      expect(await database.db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual(
        [],
      );
    },
  );

  it.each([
    { role: 'ops', site: 'expert' },
    { role: 'expert', site: 'ops' },
  ] as const)(
    'keeps the generic answer for an $role account with a wrong password on the $site site',
    async ({ role, site }) => {
      const user = await insertAccount(database.db, role);
      const { status, error } = await new TestBrowser(prod).signIn(
        site,
        user.email,
        'wrong password',
      );

      expect(status).toBe(401);
      expect(error?.message).toBe('The email or password is incorrect.');
      expect(error?.data).toMatchObject({ reason: 'invalid_credentials' });
      expect(error?.data).not.toHaveProperty('link');
    },
  );

  it('does the same password work for an unknown email or an erased account as for a wrong password', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const erased = await insertAccount(database.db, 'expert');
    await database.db.update(users).set({ passwordHash: '!erased' }).where(eq(users.id, erased.id));
    // Checks the work itself. Comparing response times fails on a busy machine.
    const verified = async (email: string) => {
      vi.mocked(verify).mockClear();
      const { status } = await new TestBrowser(dev).signIn('expert', email, 'wrong password');
      expect(status).toBe(401);
      return vi.mocked(verify).mock.calls.map(([stored, password]) => ({
        cost: String(stored).split('$').slice(1, 4).join('$'),
        password,
      }));
    };

    const known = await verified(expert.email);

    expect(known).toEqual([{ cost: 'argon2id$v=19$m=19456,t=2,p=1', password: 'wrong password' }]);
    expect(await verified('nobody@example.test')).toEqual(known);
    expect(await verified(erased.email)).toEqual(known);
  });

  it.each([
    ['an unknown email', undefined],
    ['an erased account', '!erased'],
  ])('waits for the password work to finish for %s', async (_, storedHash) => {
    const started = latch();
    const release = latch();
    vi.mocked(verify).mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return true;
    });
    let finished = false;
    const result = verifyPassword(storedHash, 'wrong password').finally(() => {
      finished = true;
    });

    await started.promise;
    // Lets every queued promise step run, so an unawaited check would show up here.
    await new Promise((resolve) => setImmediate(resolve));
    expect(finished).toBe(false);

    release.resolve();
    expect(await result).toBe(false);
  });

  it('ends at once when the account is no longer active', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(dev);
    await browser.signIn('expert', expert.email);

    await database.db.update(users).set({ status: 'suspended' }).where(eq(users.id, expert.id));

    expect((await callExpertOnly(browser, 'expert')).error?.data.code).toBe('UNAUTHORIZED');
  });
});

describe('the session cookie', () => {
  it('is httpOnly, SameSite=Lax and host-only for 30 days, and Secure in production', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const [inDev] = (await new TestBrowser(dev).signIn('expert', expert.email)).setCookies;
    const [inProd] = (await new TestBrowser(prod).signIn('expert', expert.email)).setCookies;

    for (const cookie of [inDev, inProd]) {
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Lax');
      expect(cookie).toContain('Path=/;');
      expect(cookie).toContain('Max-Age=34560000');
      expect(cookie).not.toContain('Domain');
    }
    expect(inDev).toMatch(/^aptura_session_expert=/);
    expect(inDev).not.toContain('Secure');
    expect(inProd).toMatch(/^aptura_session=/);
    expect(inProd).toContain('Secure');
  });

  it('keeps both apps signed in when one browser uses both on localhost', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const ops = await insertAccount(database.db, 'ops');
    const browser = new TestBrowser(dev);
    const me = async (site: Site) =>
      (await browser.query<{ user: { id: string } | null }>(site, 'auth.me')).data?.user?.id;

    await browser.signIn('expert', expert.email);
    await browser.signIn('ops', ops.email);
    expect([await me('expert'), await me('ops')]).toEqual([expert.id, ops.id]);

    await browser.mutate('ops', 'auth.signOut');
    expect([await me('expert'), await me('ops')]).toEqual([expert.id, undefined]);
  });

  it('rolls after recent activity without writing a cookie', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(dev);
    await browser.signIn('expert', expert.email);
    expect((await browser.query('expert', 'auth.me')).setCookies).toEqual([]);
    await database.db.execute(sql`
      UPDATE sessions SET last_seen_at = now() - interval '10 minutes',
        expires_at = now() + interval '1 day' WHERE user_id = ${expert.id}
    `);

    const renewed = await browser.query('expert', 'auth.me');

    expect(renewed.setCookies).toEqual([]);
    const [row] = await database.db.select().from(sessions).where(eq(sessions.userId, expert.id));
    expect(row?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000);
  });

  it('is refused once it has expired', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(dev);
    await browser.signIn('expert', expert.email);
    await database.db.execute(
      sql`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = ${expert.id}`,
    );

    expect((await browser.query('expert', 'auth.me')).data).toEqual({ user: null });
  });
});

describe('who can use which site', () => {
  const sites = ['expert', 'ops', null] as const;
  const roles = ['expert', 'ops'] as const;
  const environments = ['development', 'production'] as const;
  const target = (environment: (typeof environments)[number]) =>
    environment === 'production' ? prod : dev;

  describe.each(environments)('in %s', (environment) => {
    const cookieFor = (site: Site) =>
      environment === 'production' ? 'aptura_session' : `aptura_session_${site}`;

    /** A live session of `role`, put in the cookie each site reads. */
    async function browserWithSession(role: UserRole): Promise<TestBrowser> {
      const user = await insertAccount(database.db, role);
      const browser = new TestBrowser(target(environment));
      expect((await browser.signIn(role, user.email)).status).toBe(200);
      const token = browser.cookies.get(cookieFor(role)) ?? '';
      for (const site of roles) browser.cookies.set(cookieFor(site), token);
      return browser;
    }

    it.each(roles.flatMap((role) => sites.map((site) => ({ role, site }))))(
      'sign-in: $role account through site $site',
      async ({ role, site }) => {
        const user = await insertAccount(database.db, role);
        const { status } = await new TestBrowser(target(environment)).signIn(site, user.email);

        expect(status).toBe(site === role ? 200 : 403);
      },
    );

    it.each(sites.map((site) => ({ site })))('sign-up through site $site', async ({ site }) => {
      const { status } = await new TestBrowser(target(environment)).mutate(
        site,
        'auth.signUp',
        newAccount(),
      );

      expect(status).toBe(site === 'expert' ? 200 : 403);
    });

    it.each(roles.flatMap((role) => sites.map((site) => ({ role, site }))))(
      'procedures: $role session through site $site',
      async ({ role, site }) => {
        const browser = await browserWithSession(role);
        const expertOnly = await callExpertOnly(browser, site);
        const opsOnly = await callOpsOnly(browser, site);
        const me = await browser.query(site, 'auth.me');

        // Without a site no cookie is read at all, so the caller is signed out.
        const refused = site === null ? 'UNAUTHORIZED' : 'FORBIDDEN';
        const allowed = site === role;
        // Allowed calls get past the access check and find nothing.
        expect(expertOnly.error?.data.code).toBe(
          allowed && role === 'expert' ? expectedExpertAnswer : refused,
        );
        expect(opsOnly.error?.data.code).toBe(allowed && role === 'ops' ? 'NOT_FOUND' : refused);
        expect(me.data).toEqual(
          allowed ? { user: expect.objectContaining({ role }) as unknown } : { user: null },
        );
      },
    );

    const expectedExpertAnswer = 'NOT_FOUND';
  });

  it('production ignores the development header', async () => {
    const ops = await insertAccount(database.db, 'ops');
    const claimsOps = { 'x-aptura-app': 'ops', origin: PRODUCTION.OPS_APP_URL };

    const none = await new TestBrowser(prod).signIn(null, ops.email, TEST_PASSWORD, claimsOps);
    const expertEdge = await new TestBrowser(prod).signIn('expert', ops.email, TEST_PASSWORD, {
      'x-aptura-app': 'ops',
    });

    expect([none.status, expertEdge.status]).toEqual([403, 403]);
    // Still the expert site: the ops account is sent to the ops app, not signed in.
    expect([none.error?.data.reason, expertEdge.error?.data.reason]).toEqual([
      'wrong_site',
      'other_app_account',
    ]);
  });

  it('development ignores the edge header', async () => {
    const ops = await insertAccount(database.db, 'ops');

    const { status } = await new TestBrowser(dev).signIn(null, ops.email, TEST_PASSWORD, {
      'x-aptura-edge': 'ops',
    });

    expect(status).toBe(403);
  });

  it('does not accept a header that names both sites', async () => {
    const ops = await insertAccount(database.db, 'ops');

    const { status } = await new TestBrowser(prod).signIn(null, ops.email, TEST_PASSWORD, {
      'x-aptura-edge': 'expert, ops',
    });

    expect(status).toBe(403);
  });
});

describe('sign-in rate limit', () => {
  const wrong = (browser: TestBrowser, email: string, headers = {}) =>
    browser.signIn('expert', email, 'wrong password', headers);

  it('refuses attempt 11 in 15 minutes, even with the right password', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(dev);
    const statuses: number[] = [];
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      statuses.push((await wrong(browser, expert.email)).status);
    }
    const eleventh = await browser.signIn('expert', expert.email);

    expect(statuses).toEqual(Array<number>(10).fill(401));
    expect(eleventh.status).toBe(429);
    expect(eleventh.error?.data).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      reason: 'rate_limited',
    });
  });

  it('allows exactly 10 when 25 arrive together at different API processes', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const processes = [dev, createTestApp(database.db), createTestApp(database.db)];

    const results = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        wrong(new TestBrowser(processes[index % 3] ?? dev), expert.email),
      ),
    );

    expect(results.filter((result) => result.status === 401)).toHaveLength(10);
    expect(results.filter((result) => result.status === 429)).toHaveLength(15);
  });

  it('refuses a multi-sign-in batch before allocating rate-limit rows', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const input = { email: expert.email, password: 'wrong password' };
    const response = await dev.app.inject({
      method: 'POST',
      url: `/api/trpc/${Array<string>(12).fill('auth.signIn').join(',')}?batch=1`,
      headers: {
        'content-type': 'application/json',
        'x-aptura-app': 'expert',
        origin: dev.deps.env.EXPERT_APP_URL,
      },
      payload: JSON.stringify(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i, input]))),
    });

    expect(response.statusCode).toBe(400);
    expect(await database.db.select().from(rateLimits)).toEqual([]);
  });

  it('slides: old attempts drop out one at a time, and blocked ones do not count', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(dev);
    for (let attempt = 1; attempt <= 12; attempt += 1) await wrong(browser, expert.email);
    await database.db.execute(
      sql`UPDATE rate_limits SET hits[1] = clock_timestamp() - interval '16 minutes'`,
    );

    expect((await wrong(browser, expert.email)).status).toBe(401);
    expect((await wrong(browser, expert.email)).status).toBe(429);
  });

  it('is per email and network, ignores the case of the email, and resets on success', async () => {
    const expert = await insertAccount(database.db, 'expert');
    const other = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(dev, '203.0.113.1');
    for (let attempt = 1; attempt <= 9; attempt += 1) await wrong(browser, expert.email);
    expect((await browser.signIn('expert', expert.email)).status).toBe(200);
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      expect((await wrong(browser, expert.email)).status).toBe(401);
    }

    expect((await wrong(browser, expert.email.toUpperCase())).status).toBe(429);
    expect((await wrong(browser, other.email)).status).toBe(401);
    expect((await wrong(new TestBrowser(dev, '203.0.113.2'), expert.email)).status).toBe(401);
  });

  it('stores nothing that shows the email or the IP', async () => {
    await wrong(new TestBrowser(dev, '203.0.113.77'), 'ines.castillo@example.test');

    const rows = JSON.stringify(await database.db.select().from(rateLimits));
    expect(rows).not.toMatch(/ines|castillo|203\.0\.113/);
  });

  describe('behind CloudFront and the load balancer', () => {
    const forwarded = (value: string) => ({ 'x-forwarded-for': value });

    it('cannot be escaped with made-up X-Forwarded-For entries', async () => {
      const browser = new TestBrowser(prod);
      const statuses: number[] = [];
      for (let attempt = 1; attempt <= 11; attempt += 1) {
        const spoofed = `198.51.100.${attempt}, 10.0.0.${attempt}, 203.0.113.9, 130.176.1.1`;
        statuses.push((await wrong(browser, 'a@example.test', forwarded(spoofed))).status);
      }

      expect(statuses).toEqual([...Array<number>(10).fill(401), 429]);
      // A different real viewer still gets through, so it is not one shared bucket.
      const other = await wrong(
        browser,
        'a@example.test',
        forwarded('203.0.113.9, 203.0.113.10, 130.176.1.1'),
      );
      expect(other.status).toBe(401);
    });

    it('counts a whole IPv6 /64 as one viewer', async () => {
      const browser = new TestBrowser(prod);
      const statuses: number[] = [];
      for (let attempt = 1; attempt <= 11; attempt += 1) {
        const viewer = `2001:db8:1:2::${attempt.toString(16)}`;
        statuses.push(
          (await wrong(browser, 'b@example.test', forwarded(`${viewer}, 130.176.1.1`))).status,
        );
      }

      expect(statuses.at(-1)).toBe(429);
    });

    it('stores the real viewer address on the session', async () => {
      const expert = await insertAccount(database.db, 'expert');
      await new TestBrowser(prod).signIn(
        'expert',
        expert.email,
        TEST_PASSWORD,
        forwarded('198.51.100.1, 203.0.113.9, 130.176.1.1'),
      );

      const [row] = await database.db.select().from(sessions).where(eq(sessions.userId, expert.id));
      expect(row?.ip).toBe('203.0.113.9');
    });
  });

  it('never reads X-Forwarded-For outside production', async () => {
    const browser = new TestBrowser(dev);
    const statuses: number[] = [];
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      const headers = { 'x-forwarded-for': `198.51.100.${attempt}, 130.176.1.1` };
      statuses.push((await wrong(browser, 'c@example.test', headers)).status);
    }

    expect(statuses.at(-1)).toBe(429);
  });
});

it('allows just one replacement from a shared live cookie across different accounts', async () => {
  const original = await insertAccount(database.db, 'expert');
  const a = await insertAccount(database.db, 'expert');
  const b = await insertAccount(database.db, 'expert');
  const first = new TestBrowser(dev);
  const second = new TestBrowser(createTestApp(database.db));
  await first.signIn('expert', original.email);
  for (const [name, token] of first.cookies) second.cookies.set(name, token);

  const results = await Promise.all([
    first.signIn('expert', a.email),
    second.signIn('expert', b.email),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
  expect(results.find((result) => result.status === 409)?.setCookies).toEqual([]);
});

it('never renews on a rejected method or a cross-site navigation', async () => {
  const expert = await insertAccount(database.db, 'expert');
  const browser = new TestBrowser(dev);
  await browser.signIn('expert', expert.email);
  await database.db.execute(sql`
    UPDATE sessions SET last_seen_at = now() - interval '2 hours',
        expires_at = now() + interval '1 day' WHERE user_id = ${expert.id}
  `);
  const expiry = async () =>
    (await database.db.select().from(sessions).where(eq(sessions.userId, expert.id)))[0]?.expiresAt;
  const before = await expiry();
  expect((await browser.query('expert', 'auth.signOut')).status).toBe(405);
  expect(
    (
      await browser.query('expert', 'auth.me', undefined, {
        origin: undefined,
        'sec-fetch-site': 'cross-site',
      })
    ).setCookies,
  ).toEqual([]);
  expect(await expiry()).toEqual(before);
});

it('keeps the rate-limit bucket expiry aligned with a hit after waiting for its lock', async () => {
  const limit = { name: 'expiry-contention-test', limit: 10, windowSeconds: 60 };
  await consumeRateLimit(dev.deps, limit, []);
  let hit: Promise<void> | undefined;
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM rate_limits FOR UPDATE`);
    hit = consumeRateLimit(dev.deps, limit, []);
    await vi.waitFor(
      async () => {
        // Within a transaction, Postgres keeps showing each session's first-seen query.
        const waiting = await database.db.execute(sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO rate_limits%'
        `);
        expect(waiting.length).toBeGreaterThan(0);
      },
      { timeout: 5_000 },
    );
  });
  await hit;
  const [row] = await database.db.execute<{ aligned: boolean }>(sql`
    SELECT expires_at = hits[cardinality(hits)] + interval '1 minute' AS aligned
    FROM rate_limits
  `);
  expect(row?.aligned).toBe(true);
});

it('applies a shared network budget before allocating a new pair bucket', async () => {
  const browser = new TestBrowser(dev);
  await browser.signIn('expert', 'nobody@example.test');
  await database.db.execute(sql`
    UPDATE rate_limits SET hits = array_fill(clock_timestamp(), ARRAY[60])
    WHERE expires_at > clock_timestamp() + interval '2 minutes'
  `);
  const before = await database.db.select().from(rateLimits);
  const replica = createTestApp(database.db);
  const response = await new TestBrowser(replica).signIn('expert', 'another@example.test');
  expect(response.status).toBe(429);
  expect(await database.db.select().from(rateLimits)).toHaveLength(before.length);
});

it('keeps the committed session usable when resetting its pair limit fails', async () => {
  const expert = await insertAccount(database.db, 'expert');
  const browser = new TestBrowser(dev);
  const reset = vi.spyOn(database.db, 'delete').mockImplementationOnce(() => {
    throw new Error('reset unavailable');
  });
  try {
    expect((await browser.signIn('expert', expert.email)).status).toBe(200);
    expect(await browser.query('expert', 'auth.me')).toMatchObject({
      data: { user: { id: expert.id } },
    });
  } finally {
    reset.mockRestore();
  }
});

it('allows signing in again with an old revoked cookie after the overlap window', async () => {
  const expert = await insertAccount(database.db, 'expert');
  const browser = new TestBrowser(dev);
  await browser.signIn('expert', expert.email);
  const token = browser.cookies.get('aptura_session_expert') ?? '';
  await database.db.execute(sql`
    UPDATE sessions SET revoked_at = now() - interval '1 minute' WHERE user_id = ${expert.id}
  `);
  expect((await browser.signIn('expert', expert.email)).status).toBe(200);
  expect(browser.cookies.get('aptura_session_expert')).not.toBe(token);
});

it.each([
  ['renewal', false],
  ['renewal', true],
  ['sign-out', false],
  ['sign-out', true],
] as const)(
  'preserves B when A’s %s reply is delivered with B first=%s',
  async (operation, bFirst) => {
    const [a, b] = await Promise.all([
      insertAccount(database.db, 'expert'),
      insertAccount(database.db, 'expert'),
    ]);
    const browser = new TestBrowser(dev);
    await browser.signIn('expert', a.email);
    const cookieName = 'aptura_session_expert';
    const tokenA = browser.cookies.get(cookieName) ?? '';
    await database.db.execute(sql`
    UPDATE sessions SET last_seen_at = now() - interval '2 hours' WHERE user_id = ${a.id}
  `);

    // Execute A's request on the server, hold the response, and execute B's
    // request with the same incoming cookie. The jar sees neither response yet.
    const headers = {
      cookie: `${cookieName}=${tokenA}`,
      'x-aptura-app': 'expert',
      origin: dev.deps.env.EXPERT_APP_URL,
    };
    const old =
      operation === 'renewal'
        ? await dev.app.inject({ url: '/api/trpc/auth.me', headers })
        : await dev.app.inject({
            method: 'POST',
            url: '/api/trpc/auth.signOut',
            headers,
            payload: {},
          });
    expect(old.statusCode).toBe(200);
    const next = await dev.app.inject({
      method: 'POST',
      url: '/api/trpc/auth.signIn',
      headers,
      payload: { email: b.email, password: TEST_PASSWORD },
    });
    expect(next.statusCode).toBe(200);
    for (const reply of bFirst ? [next, old] : [old, next]) {
      for (const cookie of reply.cookies) {
        if (cookie.value === '' || cookie.maxAge === 0) browser.cookies.delete(cookie.name);
        else browser.cookies.set(cookie.name, cookie.value);
      }
    }
    expect(await browser.query('expert', 'auth.me')).toMatchObject({
      data: { user: { id: b.id } },
    });
    expect(old.cookies).toEqual([]);
    const stale = new TestBrowser(dev);
    stale.cookies.set(cookieName, tokenA);
    expect(await stale.query('expert', 'auth.me')).toMatchObject({ data: { user: null } });
    expect(await stale.mutate('expert', 'auth.signOut')).toMatchObject({ setCookies: [] });
    expect(await browser.query('expert', 'auth.me')).toMatchObject({
      data: { user: { id: b.id } },
    });
  },
);

it('shares expert admission across replicas and reserves the ops site budget', async () => {
  const replica = createTestApp(database.db, { env: PRODUCTION });
  const ops = await insertAccount(database.db, 'ops');
  const expertOnFirst = new TestBrowser(prod, '203.0.113.1');
  const expertOnReplica = new TestBrowser(replica, '203.0.113.2');

  expect((await expertOnFirst.signIn('expert', 'one@example.test')).status).toBe(401);
  expect((await expertOnReplica.signIn('expert', 'two@example.test')).status).toBe(401);
  // Fill the time window recorded by the real request without paying for
  // hundreds of identical Argon2 calls or letting good test runs age it out.
  await database.db.execute(sql`
    UPDATE rate_limits SET hits = array_fill(clock_timestamp(), ARRAY[1000])
    WHERE expires_at < clock_timestamp() + interval '2 minutes'
  `);
  expect((await expertOnReplica.signIn('expert', 'three@example.test')).status).toBe(429);
  expect((await new TestBrowser(replica, '203.0.113.1').signIn('ops', ops.email)).status).toBe(200);
});

it.each(['switch', 'renewal'] as const)(
  'orders a session switch and renewal when %s locks A first',
  async (first) => {
    const [a, b] = await Promise.all([
      insertAccount(database.db, 'expert'),
      insertAccount(database.db, 'expert'),
    ]);
    const browser = new TestBrowser(dev);
    expect((await browser.signIn('expert', a.email)).status).toBe(200);
    await database.db.execute(sql`
    UPDATE sessions SET last_seen_at = now() - interval '2 hours' WHERE user_id = ${a.id}
  `);
    const [original] = await database.db.select().from(sessions).where(eq(sessions.userId, a.id));
    if (original === undefined) throw new Error('Missing session for A');

    const renew = (db: Db) =>
      withTestReplica(db, browser, (request) => request.query('expert', 'auth.me'));
    const switchAccount = (db: Db) =>
      withTestReplica(db, browser, (request) => request.signIn('expert', b.email));
    const race = { pauseAfter: userForUpdate, userId: a.id, waitsOn: userForUpdate };
    const [changed, old] =
      first === 'switch'
        ? await lockRace(database, { ...race, first: switchAccount, second: renew })
        : (await lockRace(database, { ...race, first: renew, second: switchAccount })).reverse();
    expect(changed?.status).toBe(200);
    expect(old?.status).toBe(200);
    expect(old?.setCookies).toEqual([]);
    const [revoked] = await database.db.select().from(sessions).where(eq(sessions.userId, a.id));
    expect(revoked?.revokedAt).toBeInstanceOf(Date);
    if (first === 'switch') {
      expect(revoked?.lastSeenAt).toEqual(original.lastSeenAt);
      expect(revoked?.expiresAt).toEqual(original.expiresAt);
    } else {
      expect(revoked?.lastSeenAt.getTime()).toBeGreaterThan(original.lastSeenAt.getTime());
      expect(revoked?.expiresAt.getTime()).toBeGreaterThanOrEqual(original.expiresAt.getTime());
    }
    expect(await browser.query('expert', 'auth.me')).toMatchObject({ data: { user: null } });
  },
);

it('rejects a streamed logout with a real cookie before revoking it', async () => {
  const account = await insertAccount(database.db, 'expert');
  const browser = new TestBrowser(dev);
  expect((await browser.signIn('expert', account.email)).status).toBe(200);
  const reply = await dev.app.inject({
    method: 'POST',
    url: '/api/trpc/auth.signOut?batch=1',
    headers: {
      cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      'x-aptura-app': 'expert',
      origin: dev.deps.env.EXPERT_APP_URL,
      'trpc-accept': 'application/jsonl',
    },
    payload: { 0: {} },
  });
  expect(reply.statusCode).toBe(400);
  expect(reply.cookies).toEqual([]);
  expect(await browser.query('expert', 'auth.me')).toMatchObject({
    data: { user: { id: account.id } },
  });
});
