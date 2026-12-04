import {
  applications,
  applicationSteps,
  contracts,
  contractTemplates,
  contractTemplateVersions,
  eraseExpertPersonalData,
  events,
  ExpertErasedError,
  expertProfiles,
  fakeOperations,
  fakeProviderStates,
  files,
  identityVerifications,
  newId,
  offers,
  outboxMessages,
  providerOperations,
  rateLimits,
  users,
  type ApplicationStatus,
  type StepKind,
} from '@aptura/db';
import { FakeIdentity } from '@aptura/ports';
import { and, asc, eq, like, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  makeApplication,
  makeApplicationStep,
  makeJob,
  makeJobStep,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { buildJobHandlers } from '../../job-handlers.js';
import {
  createTestApp,
  insertAccount,
  TestBrowser,
  withTestReplica,
  type TestApp,
} from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { AppError } from '../../core/errors/app-error.js';
import { createLogger } from '../../core/logger.js';
import type * as Proof from '../../core/pipeline/proof.js';
import { readIdentityProof } from '../../core/pipeline/proof.js';
import { refreshIdentity, startIdentity } from './identity.js';
import type * as Operations from './operations.js';
import {
  connectedOfferTerms,
  downloadAgreement,
  lockExpertWork,
  readMyProof,
  readMyProofView,
  readProofView,
  reopenOperation,
  retryingWrite,
  type ProviderDeps,
} from './operations.js';

/** Runs after the next proof read, before anything else in its status is read. */
const betweenReads = vi.hoisted(() => ({ run: null as (() => Promise<void>) | null }));

vi.mock('../../core/pipeline/proof.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Proof>();
  const readProof: typeof actual.readProof = async (...args) => {
    const proof = await actual.readProof(...args);
    await betweenReads.run?.();
    return proof;
  };
  return { ...actual, readProof };
});

/** The real services. Tests can see whether a route called one. */
vi.mock('./operations.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Operations>();
  return {
    ...actual,
    reopenOperation: vi.fn(actual.reopenOperation),
    downloadAgreement: vi.fn(actual.downloadAgreement),
  };
});

const database = useTestDatabase();
let target: TestApp;

beforeEach(async () => {
  target = createTestApp(database.db);
  await database.db.delete(rateLimits);
});

/** The routes that must be told whose account the page is showing. */
const ACCOUNT_ROUTES = [
  ['query', 'onboarding.myProof'],
  ['mutate', 'onboarding.startIdentity'],
  ['mutate', 'onboarding.refreshIdentity'],
  ['mutate', 'onboarding.startContract'],
  ['mutate', 'onboarding.refreshContract'],
] as const;

/** Like the real page, says whose account it's showing. A test can send its own input instead. */
class AccountBrowser extends TestBrowser {
  constructor(private readonly accountId: string) {
    super(target);
  }

  private withAccount(path: string, input: unknown) {
    return input === undefined && ACCOUNT_ROUTES.some(([, route]) => route === path)
      ? { expectedExpertId: this.accountId }
      : input;
  }

  override query<T = unknown>(...[site, path, input, headers]: Parameters<TestBrowser['query']>) {
    return super.query<T>(site, path, this.withAccount(path, input), headers);
  }

  override mutate<T = unknown>(...[site, path, input, headers]: Parameters<TestBrowser['mutate']>) {
    return super.mutate<T>(site, path, this.withAccount(path, input), headers);
  }
}

async function signedIn(role: 'expert' | 'ops') {
  const user = await insertAccount(database.db, role);
  const browser = new AccountBrowser(user.id);
  expect((await browser.signIn(role, user.email)).status).toBe(200);
  return { ...user, browser };
}

async function addApplication(
  expertId: string,
  kinds: readonly StepKind[] = ['identity', 'contract'],
  status: ApplicationStatus = 'onboarding',
) {
  const { db } = database;
  const ops = await insertUser(db, 'ops');
  const job = await makeJob(db, ops.id);
  const application = await makeApplication(db, expertId, job.id);
  await db
    .update(applications)
    .set({ status, submittedAt: new Date() })
    .where(eq(applications.id, application.id));
  for (const [position, kind] of kinds.entries()) {
    const jobStep = await makeJobStep(db, job.id, position + 1, kind);
    await makeApplicationStep(db, application, jobStep.id);
  }
  return application.id;
}

const operations = (expertId: string) =>
  database.db
    .select()
    .from(providerOperations)
    .where(eq(providerOperations.expertId, expertId))
    .orderBy(asc(providerOperations.createdAt), asc(providerOperations.id));

const checks = (expertId: string) =>
  database.db
    .select()
    .from(identityVerifications)
    .where(eq(identityVerifications.expertId, expertId))
    .orderBy(asc(identityVerifications.createdAt), asc(identityVerifications.id));

const providerEvents = async (expertId: string) =>
  (
    await database.db
      .select({ type: events.type, payload: events.payload, subjectId: events.subjectId })
      .from(events)
      .where(
        and(
          eq(events.expertId, expertId),
          sql`(${like(events.type, 'identity.%')} OR ${like(events.type, 'provider_operation.%')})`,
        ),
      )
      .orderBy(asc(events.id))
  ).map(({ type, payload, subjectId }) => ({ type, payload, subjectId }));

const stepStates = async (applicationId: string) =>
  (
    await database.db
      .select({ status: applicationSteps.status })
      .from(applicationSteps)
      .where(eq(applicationSteps.applicationId, applicationId))
      .orderBy(asc(applicationSteps.createdAt), asc(applicationSteps.id))
  ).map(({ status }) => status);

const cleanups = (operationId: string) =>
  database.db
    .select({ payload: outboxMessages.payload })
    .from(outboxMessages)
    .where(
      and(
        eq(outboxMessages.jobName, 'pipeline.cleanup_provider'),
        sql`${outboxMessages.payload}->>'operationId' = ${operationId}`,
      ),
    );

const routeIsOff = {
  status: 404,
  error: { message: 'This does not exist.', data: { reason: 'not_found' } },
};

/** Everything a refused route could have changed. */
async function savedState() {
  const { db } = database;
  return {
    operations: await db.select().from(providerOperations).orderBy(asc(providerOperations.id)),
    checks: await db.select().from(identityVerifications).orderBy(asc(identityVerifications.id)),
    providerRefs: await db.select().from(fakeOperations).orderBy(asc(fakeOperations.ref)),
    providerStates: await db.select().from(fakeProviderStates).orderBy(asc(fakeProviderStates.ref)),
    applications: await db.select().from(applications).orderBy(asc(applications.id)),
    steps: await db.select().from(applicationSteps).orderBy(asc(applicationSteps.id)),
    jobs: await db.select().from(outboxMessages).orderBy(asc(outboxMessages.id)),
    events: await db.select().from(events).orderBy(asc(events.id)),
    limits: await db.select().from(rateLimits).orderBy(asc(rateLimits.keyHash)),
  };
}

/** For calling the service directly. */
function providerDeps(): ProviderDeps {
  const { env, ports, seams } = target.deps;
  return {
    db: database.db,
    env,
    ports,
    lifecycle: seams.applicationLifecycle,
    readOfferTerms: null,
    signal: new AbortController().signal,
    write: retryingWrite(database.db),
  };
}

/**
 * For a refresh. Its first write is only the account check, and works normally.
 * After that, each try does its real work, then Postgres fails the first `times`.
 */
function failingSaves(sqlState: string, times: number) {
  const deps = providerDeps();
  const tries = { count: 0 };
  const write = deps.write;
  let checked = false;
  deps.write = (work) => {
    if (!checked) {
      checked = true;
      return write(work);
    }
    return write(async (tx) => {
      const result = await work(tx);
      tries.count += 1;
      if (tries.count <= times) {
        await tx.execute(
          sql.raw(`DO $$ BEGIN RAISE EXCEPTION 'test' USING ERRCODE = '${sqlState}'; END $$`),
        );
      }
      return result;
    });
  };
  return { deps, tries };
}

function fakeIdentity(): FakeIdentity {
  const { identity } = target.deps.ports;
  if (!(identity instanceof FakeIdentity)) throw new Error('Expected the fake provider');
  return identity;
}

async function startedExpert() {
  const expert = await signedIn('expert');
  const applicationId = await addApplication(expert.id);
  const started = await expert.browser.mutate<{ url: string }>(
    'expert',
    'onboarding.startIdentity',
  );
  expect(started.status, started.raw).toBe(200);
  const [operation] = await operations(expert.id);
  const [check] = await checks(expert.id);
  if (operation === undefined || check === undefined) throw new Error('Nothing was started');
  return { expert, applicationId, url: started.data?.url, operation, check };
}

const refresh = (browser: TestBrowser) =>
  browser.mutate<{ state: string }>('expert', 'onboarding.refreshIdentity');

describe('starting an identity check', () => {
  it('saves one operation, one check and one link, and repeats return the same link', async () => {
    const { expert, applicationId, url, operation, check } = await startedExpert();
    expect(operation).toMatchObject({ kind: 'identity', state: 'open', provider: 'fake', url });
    expect(check).toMatchObject({
      id: operation.identityVerificationId,
      status: 'pending',
      providerReference: `fake-idv-${operation.id}`,
    });
    expect(await stepStates(applicationId)).toEqual(['in_progress', 'locked']);
    const before = await providerEvents(expert.id);
    expect(before).toEqual([
      { type: 'identity.started', subjectId: check.id, payload: { operationId: operation.id } },
    ]);

    const again = await expert.browser.mutate('expert', 'onboarding.startIdentity');
    expect(again.data).toEqual({ operationId: operation.id, url });
    expect(await operations(expert.id)).toEqual([operation]);
    expect(await checks(expert.id)).toEqual([check]);
    expect(await providerEvents(expert.id)).toEqual(before);
  });

  it('keeps a lost reply recoverable, and the retry uses the same operation', async () => {
    const expert = await signedIn('expert');
    await addApplication(expert.id);
    const create = fakeIdentity().createSession.bind(fakeIdentity());
    const spy = vi.spyOn(fakeIdentity(), 'createSession').mockImplementationOnce(async (input) => {
      await create(input);
      throw new Error('private provider detail');
    });
    const lost = await expert.browser.mutate('expert', 'onboarding.startIdentity');
    expect(lost).toMatchObject({
      status: 503,
      error: { data: { reason: 'provider_unavailable' } },
    });
    expect(lost.raw).not.toContain('private provider detail');
    const [waiting] = await operations(expert.id);
    expect(waiting).toMatchObject({ state: 'creating', url: null });
    expect(await checks(expert.id)).toEqual([]);

    const retry = await expert.browser.mutate<{ url: string }>(
      'expert',
      'onboarding.startIdentity',
    );
    expect(retry.status).toBe(200);
    expect(spy.mock.calls.map(([input]) => input.operationId)).toEqual([waiting?.id, waiting?.id]);
    expect(await operations(expert.id)).toMatchObject([{ id: waiting?.id, state: 'open' }]);
    expect(await checks(expert.id)).toHaveLength(1);
  });

  it('replaces a seeded pending check that has no operation', async () => {
    const expert = await signedIn('expert');
    await addApplication(expert.id);
    const oldId = newId();
    await database.db.insert(identityVerifications).values({
      id: oldId,
      expertId: expert.id,
      provider: 'fake',
      providerReference: `seed-${expert.id}`,
    });
    const started = await expert.browser.mutate('expert', 'onboarding.startIdentity');
    expect(started.status, started.raw).toBe(200);
    expect((await checks(expert.id)).map(({ status }) => status).sort()).toEqual([
      'cancelled',
      'pending',
    ]);
    expect(await providerEvents(expert.id)).toMatchObject([
      {
        type: 'identity.cancelled',
        subjectId: oldId,
        payload: { operationId: null, cause: 'replaced' },
      },
      { type: 'identity.started' },
    ]);
  });

  it('allows self-serve identity before an offer, while still refusing done or blocked accounts', async () => {
    const none = await signedIn('expert');
    await addApplication(none.id, ['identity'], 'offered');
    const early = await none.browser.mutate('expert', 'onboarding.startIdentity');
    expect(early.status, early.raw).toBe(200);

    const ordered = await signedIn('expert');
    await addApplication(ordered.id, ['contract', 'identity']);
    const locked = await ordered.browser.mutate('expert', 'onboarding.startIdentity');
    expect(locked.status, locked.raw).toBe(200);

    const done = await signedIn('expert');
    await addApplication(done.id);
    await database.db.insert(identityVerifications).values({
      expertId: done.id,
      status: 'approved',
      provider: 'fake',
      providerReference: `seed-${done.id}`,
      completedAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const finished = await done.browser.mutate('expert', 'onboarding.startIdentity');
    expect(finished).toMatchObject({ status: 412, error: { data: { reason: 'step_done' } } });

    const blocked = await signedIn('expert');
    await addApplication(blocked.id);
    await database.db
      .update(expertProfiles)
      .set({ poolStatus: 'blocked' })
      .where(eq(expertProfiles.userId, blocked.id));
    const refused = await blocked.browser.mutate('expert', 'onboarding.startIdentity');
    expect(refused).toMatchObject({ status: 403, error: { data: { reason: 'account_blocked' } } });

    for (const { id } of [none, ordered]) expect(await operations(id)).toHaveLength(1);
    for (const { id } of [done, blocked]) expect(await operations(id)).toEqual([]);
  });

  it.each(['ready', 'staffed'] as const)(
    'lets a %s expert renew an expired check without moving the application',
    async (status) => {
      const expert = await signedIn('expert');
      const applicationId = await addApplication(expert.id, ['identity'], status);
      const expiresAt = new Date(Date.now() - 1_000);
      await database.db.insert(identityVerifications).values({
        expertId: expert.id,
        status: 'approved',
        provider: 'fake',
        providerReference: `seed-${expert.id}`,
        completedAt: new Date(expiresAt.getTime() - 86_400_000),
        expiresAt,
      });
      const before = await expert.browser.query('expert', 'onboarding.myProof');
      expect(before.data).toMatchObject({
        identity: { state: 'expired', nextAction: 'start', expiresAt: expiresAt.toISOString() },
      });
      expect((await expert.browser.mutate('expert', 'onboarding.startIdentity')).status).toBe(200);
      const [application] = await database.db
        .select({ status: applications.status })
        .from(applications)
        .where(eq(applications.id, applicationId));
      expect(application).toEqual({ status });
    },
  );
});

describe('refreshing an identity check', () => {
  it('marks a returned check as waiting once', async () => {
    const { expert, operation, check } = await startedExpert();
    expect((await refresh(expert.browser)).data).toMatchObject({
      state: 'waiting',
      nextAction: 'check_again',
    });
    const [first] = await operations(expert.id);
    expect(first).toMatchObject({ state: 'waiting', url: operation.url });
    expect(first?.handedInAt).toBeInstanceOf(Date);
    expect((await refresh(expert.browser)).status).toBe(200);
    expect(await operations(expert.id)).toEqual([first]);
    expect((await providerEvents(expert.id)).slice(1)).toEqual([
      { type: 'identity.submitted', subjectId: check.id, payload: { operationId: operation.id } },
    ]);
  });

  it('after Back with no answer, offers both actions, and Continue returns the same link', async () => {
    const { expert, url, check } = await startedExpert();
    const mine = async () =>
      (
        await expert.browser.query<{ identity: Record<string, unknown> }>(
          'expert',
          'onboarding.myProof',
        )
      ).data?.identity;
    expect(await mine()).toMatchObject({ nextAction: 'continue', canContinue: true });

    expect((await refresh(expert.browser)).data).toMatchObject({
      nextAction: 'check_again',
      canContinue: true,
    });
    const before = await operations(expert.id);
    const again = await expert.browser.mutate('expert', 'onboarding.startIdentity');
    expect(again.data).toEqual({ operationId: before[0]?.id, url });
    expect(await operations(expert.id)).toEqual(before);
    expect(await checks(expert.id)).toEqual([check]);

    await fakeIdentity().resolve(check.providerReference, { status: 'approved' });
    expect((await refresh(expert.browser)).data).toMatchObject({
      state: 'current',
      canContinue: false,
    });
  });

  it.each(['40P01', '40001'])(
    'after %s, runs the whole save again but asks the provider once',
    async (sqlState) => {
      const { expert, applicationId, check } = await startedExpert();
      await fakeIdentity().resolve(check.providerReference, { status: 'approved' });
      const asked = vi.spyOn(fakeIdentity(), 'getResult');
      const { deps, tries } = failingSaves(sqlState, 2);
      await refreshIdentity(deps, expert.id);
      expect(tries.count).toBe(3);
      expect(asked).toHaveBeenCalledOnce();
      expect(await checks(expert.id)).toMatchObject([{ status: 'approved' }]);
      expect(await stepStates(applicationId)).toEqual(['passed', 'available']);
      expect((await providerEvents(expert.id)).map(({ type }) => type)).toEqual([
        'identity.started',
        'identity.approved',
      ]);
    },
  );

  it.each([
    { sqlState: '40P01', tries: 3 },
    { sqlState: '23514', tries: 1 },
  ])('saves nothing if every try fails with $sqlState', async ({ sqlState, tries: expected }) => {
    const { expert, check } = await startedExpert();
    await fakeIdentity().resolve(check.providerReference, { status: 'approved' });
    const before = await savedState();
    const asked = vi.spyOn(fakeIdentity(), 'getResult');
    const { deps, tries } = failingSaves(sqlState, Infinity);
    await expect(refreshIdentity(deps, expert.id)).rejects.toThrow();
    expect(tries.count).toBe(expected);
    expect(asked).toHaveBeenCalledOnce();
    expect(await savedState()).toEqual(before);

    // The provider still has the answer, so asking again saves it.
    expect((await refresh(expert.browser)).data).toMatchObject({ state: 'current' });
  });

  it.each(['suspended', 'blocked'] as const)(
    'saves nothing if the account is %s while the provider replies, then recovers it',
    async (change) => {
      const { expert, check } = await startedExpert();
      const setBlocked = async (blocked: boolean) => {
        if (change === 'suspended') {
          await database.db
            .update(users)
            .set({ status: blocked ? 'suspended' : 'active' })
            .where(eq(users.id, expert.id));
        } else {
          await database.db
            .update(expertProfiles)
            .set({ poolStatus: blocked ? 'blocked' : 'active' })
            .where(eq(expertProfiles.userId, expert.id));
        }
      };
      await fakeIdentity().resolve(check.providerReference, { status: 'approved' });
      const before = { operations: await operations(expert.id), checks: await checks(expert.id) };
      vi.spyOn(fakeIdentity(), 'getResult').mockImplementationOnce(async () => {
        await setBlocked(true);
        return { status: 'approved' };
      });
      await expect(refreshIdentity(providerDeps(), expert.id)).rejects.toMatchObject({
        reason: 'account_blocked',
      });
      expect({
        operations: await operations(expert.id),
        checks: await checks(expert.id),
      }).toEqual(before);

      await setBlocked(false);
      await refreshIdentity(providerDeps(), expert.id);
      expect(await checks(expert.id)).toMatchObject([{ status: 'approved' }]);
    },
  );

  it('uses one approval for all of the expert’s applications', async () => {
    const { expert, applicationId, check } = await startedExpert();
    const second = await addApplication(expert.id);
    await fakeIdentity().resolve(check.providerReference, { status: 'approved' });
    await refresh(expert.browser);
    for (const id of [applicationId, second]) {
      expect(await stepStates(id)).toEqual(['passed', 'available']);
    }
    expect(await checks(expert.id)).toHaveLength(1);
  });

  it('counts an approval with no expiry as one that never expires', async () => {
    const expert = await insertUser(database.db, 'expert');
    const completedAt = new Date('2020-01-01T00:00:00Z');
    await database.db.insert(identityVerifications).values({
      expertId: expert.id,
      status: 'approved',
      provider: 'fake',
      providerReference: `no-expiry-${expert.id}`,
      completedAt,
    });
    expect(await readIdentityProof(database.db, expert.id)).toEqual({
      decidedAt: completedAt,
      expiresAt: null,
    });
  });

  it('saves an approval for exactly 730 days and opens the next step', async () => {
    const { expert, applicationId, operation, check } = await startedExpert();
    await fakeIdentity().resolve(check.providerReference, { status: 'approved' });
    const done = await refresh(expert.browser);
    expect(done.data).toMatchObject({ state: 'current', nextAction: 'none' });
    const [saved] = await checks(expert.id);
    if (saved?.completedAt == null || saved.expiresAt == null) throw new Error('Not approved');
    expect(saved.status).toBe('approved');
    expect(saved.expiresAt.getTime() - saved.completedAt.getTime()).toBe(730 * 86_400_000);
    const [ended] = await operations(expert.id);
    expect(ended).toMatchObject({ id: operation.id, state: 'approved', url: null });
    expect(await stepStates(applicationId)).toEqual(['passed', 'available']);
    expect((await providerEvents(expert.id)).map(({ type }) => type)).toEqual([
      'identity.started',
      'identity.approved',
    ]);

    await refresh(expert.browser);
    expect(await checks(expert.id)).toEqual([saved]);
    expect(await operations(expert.id)).toEqual([ended]);
  });

  it('keeps a rejection reason private, and nobody can reopen it', async () => {
    const reason = 'Document number 12345 did not match';
    const { expert, applicationId, operation, check } = await startedExpert();
    await fakeIdentity().resolve(check.providerReference, { status: 'rejected', reason });
    const rejected = await refresh(expert.browser);
    expect(rejected.data).toMatchObject({ state: 'rejected', nextAction: 'wait_for_team' });
    const mine = await expert.browser.query('expert', 'onboarding.myProof');
    expect(rejected.raw + mine.raw).not.toContain('12345');
    expect((await checks(expert.id))[0]?.failureReason).toBe(reason);
    expect(await stepStates(applicationId)).toEqual(['failed', 'locked']);
    const tooSoon = await expert.browser.mutate('expert', 'onboarding.startIdentity');
    expect(tooSoon).toMatchObject({
      status: 412,
      // It can't promise another try, because reopening is off.
      error: {
        message:
          'You can’t start this again. experts@aptura.example is a demo placeholder and is not monitored.',
        data: { reason: 'step_locked' },
      },
    });

    const ops = await signedIn('ops');
    const seen = await ops.browser.query('ops', 'onboarding.expertProof', { expertId: expert.id });
    expect(seen.data).toMatchObject({
      identity: { state: 'rejected', canReopen: false },
      contract: { canReopen: false },
    });
    expect(seen.raw).not.toContain('12345');

    const input = { operationId: operation.id, reason: 'A clearer photo is on its way' };
    const reopen = 'onboarding.reopenOperation';
    const before = await savedState();
    // A real rejected operation and one that doesn't exist look the same.
    for (const operationId of [operation.id, newId()]) {
      expect(await ops.browser.mutate('ops', reopen, { ...input, operationId })).toMatchObject(
        routeIsOff,
      );
    }
    expect((await expert.browser.mutate('expert', reopen, input)).status).toBe(403);
    expect((await new TestBrowser(target).mutate('ops', reopen, input)).status).toBe(401);
    for (const bad of ['too short', ' '.repeat(20), 'x'.repeat(1001)]) {
      expect((await ops.browser.mutate('ops', reopen, { ...input, reason: bad })).status).toBe(400);
    }
    expect(await savedState()).toEqual(before);
    expect(await stepStates(applicationId)).toEqual(['failed', 'locked']);
    expect((await expert.browser.mutate('expert', 'onboarding.startIdentity')).status).toBe(412);
  });

  it('records the reopened event when there is no open step to reopen', async () => {
    const expert = await signedIn('expert');
    await addApplication(expert.id, ['identity'], 'ready');
    expect((await expert.browser.mutate('expert', 'onboarding.startIdentity')).status).toBe(200);
    const [operation] = await operations(expert.id);
    const [check] = await checks(expert.id);
    if (operation === undefined || check === undefined) throw new Error('Nothing was started');
    await fakeIdentity().resolve(check.providerReference, { status: 'rejected' });
    await refresh(expert.browser);
    const ops = await insertUser(database.db, 'ops');
    // The route is off, so this calls the service directly.
    await reopenOperation(providerDeps(), ops.id, {
      operationId: operation.id,
      reason: 'Checked by phone with them',
    });
    expect((await providerEvents(expert.id)).at(-1)).toEqual({
      type: 'provider_operation.reopened',
      subjectId: operation.id,
      payload: { stepKind: 'identity' },
    });
  });

  it('changes nothing when the provider cannot be reached', async () => {
    const { expert, operation } = await startedExpert();
    vi.spyOn(fakeIdentity(), 'getResult').mockRejectedValueOnce(new Error('private detail'));
    const failed = await refresh(expert.browser);
    expect(failed).toMatchObject({
      status: 503,
      error: { data: { reason: 'provider_unavailable' } },
    });
    expect(failed.raw).not.toContain('private detail');
    expect(await operations(expert.id)).toEqual([operation]);
  });
});

describe('refreshing after the account changes', () => {
  const LIVE = ['creating', 'open', 'waiting'] as const;

  /** Unsent work, as a create that never reached the provider leaves it. */
  async function liveWork(state: (typeof LIVE)[number]) {
    if (state === 'creating') {
      const expert = await signedIn('expert');
      await addApplication(expert.id);
      vi.spyOn(fakeIdentity(), 'createSession').mockRejectedValueOnce(new Error('lost request'));
      expect((await expert.browser.mutate('expert', 'onboarding.startIdentity')).status).toBe(503);
      expect(await operations(expert.id)).toMatchObject([{ state }]);
      return expert;
    }
    const { expert } = await startedExpert();
    if (state === 'waiting') await refresh(expert.browser);
    expect(await operations(expert.id)).toMatchObject([{ state }]);
    return expert;
  }

  /** Any call would fail, so it would give a different error. */
  function failingProvider() {
    const down = () => Promise.reject(new Error('private detail'));
    const create = vi.spyOn(fakeIdentity(), 'createSession').mockImplementation(down);
    const result = vi.spyOn(fakeIdentity(), 'getResult').mockImplementation(down);
    create.mockClear();
    result.mockClear();
    return () => [create.mock.calls.length, result.mock.calls.length];
  }

  async function change(expertId: string, to: 'blocked' | 'suspended' | 'erased') {
    const { db } = database;
    if (to === 'blocked') {
      await db
        .update(expertProfiles)
        .set({ poolStatus: 'blocked' })
        .where(eq(expertProfiles.userId, expertId));
    } else if (to === 'suspended') {
      await db.update(users).set({ status: 'suspended' }).where(eq(users.id, expertId));
    } else {
      await db.transaction((tx) => eraseExpertPersonalData(tx, expertId, { actorUserId: null }), {
        isolationLevel: 'read committed',
      });
    }
  }

  it.each(
    LIVE.flatMap((state) =>
      (['blocked', 'suspended', 'erased'] as const).map((to) => ({ state, to })),
    ),
  )('never calls the provider for $state work once $to', async ({ state, to }) => {
    const expert = await liveWork(state);
    await change(expert.id, to);
    const providerCalls = failingProvider();
    const before = await savedState();
    const refused: unknown = await refreshIdentity(providerDeps(), expert.id).catch(
      (error: unknown) => error,
    );
    if (to === 'erased') expect(refused).toBeInstanceOf(ExpertErasedError);
    else expect(refused).toMatchObject({ code: 'FORBIDDEN', reason: 'account_blocked' });
    expect(providerCalls()).toEqual([0, 0]);
    expect(await savedState()).toEqual(before);
  });

  it.each(LIVE)(
    'over HTTP, refuses a blocked expert with %s work, even if the provider is down',
    async (state) => {
      const expert = await liveWork(state);
      await change(expert.id, 'blocked');
      const providerCalls = failingProvider();
      const { limits: limitsBefore, ...before } = await savedState();
      const refused = await refresh(expert.browser);
      expect(refused).toMatchObject({
        status: 403,
        error: { data: { reason: 'account_blocked' } },
      });
      expect(refused.raw).not.toContain('private detail');
      expect(providerCalls()).toEqual([0, 0]);
      // The route counts the request first. Nothing else changes.
      const { limits, ...after } = await savedState();
      expect(after).toEqual(before);
      const hits = (rows: typeof limits) => rows.reduce((sum, row) => sum + row.hits.length, 0);
      expect(hits(limits)).toBe(hits(limitsBefore) + 1);
    },
  );
});

describe('what the expert is offered', () => {
  const mine = async (browser: TestBrowser) =>
    (await browser.query<{ identity: Record<string, unknown> }>('expert', 'onboarding.myProof'))
      .data?.identity;
  /** Without the account check, which refuses a blocked expert before this. */
  const viewOf = (expertId: string) =>
    database.db.transaction((tx) => readProofView(tx, expertId, 'identity'));
  const block = (expertId: string) =>
    database.db
      .update(expertProfiles)
      .set({ poolStatus: 'blocked' })
      .where(eq(expertProfiles.userId, expertId));

  it('names its live work, from before its link is saved until it ends', async () => {
    const expert = await signedIn('expert');
    await addApplication(expert.id);
    expect(await mine(expert.browser)).toMatchObject({ state: 'none', operationId: null });

    vi.spyOn(fakeIdentity(), 'createSession').mockRejectedValueOnce(new Error('lost reply'));
    const start = () =>
      expert.browser.mutate<{ operationId: string }>('expert', 'onboarding.startIdentity');
    expect((await start()).status).toBe(503);
    const [operation] = await operations(expert.id);
    if (operation === undefined) throw new Error('Nothing was saved');
    const operationId = operation.id;
    expect(await mine(expert.browser)).toMatchObject({ state: 'starting', operationId });

    expect((await start()).data).toMatchObject({ operationId });
    expect(await mine(expert.browser)).toMatchObject({ state: 'open', operationId });
    expect((await refresh(expert.browser)).data).toMatchObject({ state: 'waiting', operationId });
    expect(await mine(expert.browser)).toMatchObject({ state: 'waiting', operationId });

    await fakeIdentity().resolve(`fake-idv-${operationId}`, { status: 'approved' });
    const ended = { state: 'current', operationId: null };
    expect((await refresh(expert.browser)).data).toMatchObject(ended);
    expect(await mine(expert.browser)).toMatchObject(ended);
  });

  it('names no work after a rejection', async () => {
    const { expert, check } = await startedExpert();
    await fakeIdentity().resolve(check.providerReference, { status: 'rejected' });
    expect((await refresh(expert.browser)).data).toMatchObject({
      state: 'rejected',
      operationId: null,
    });
  });

  it.each(['open', 'waiting'] as const)(
    'for %s work they can’t continue, is only to check again',
    async (state) => {
      for (const reason of ['blocked', 'no open application'] as const) {
        const { expert, applicationId } = await startedExpert();
        if (state === 'waiting') await refresh(expert.browser);
        if (reason === 'blocked') await block(expert.id);
        else {
          await database.db
            .update(applications)
            .set({ status: 'declined', decidedAt: new Date() })
            .where(eq(applications.id, applicationId));
        }
        expect(await viewOf(expert.id), reason).toMatchObject(
          reason === 'blocked'
            ? { state, nextAction: 'check_again', canContinue: false }
            : {
                state,
                nextAction: state === 'open' ? 'continue' : 'check_again',
                canContinue: true,
              },
        );
      }
    },
  );

  it.each(['blocked', 'suspended', 'deactivated'] as const)(
    'is a 403 with no status once they are %s, until they are allowed again',
    async (to) => {
      const { expert } = await startedExpert();
      const read = () => expert.browser.query('expert', 'onboarding.myProof');
      const set = (allowed: boolean) =>
        to === 'blocked'
          ? database.db
              .update(expertProfiles)
              .set({ poolStatus: allowed ? 'active' : to })
              .where(eq(expertProfiles.userId, expert.id))
              .execute()
          : database.db
              .update(users)
              .set({ status: allowed ? 'active' : to })
              .where(eq(users.id, expert.id))
              .execute();
      // After an action, then when it's read again, and when it's opened again.
      expect((await read()).status).toBe(200);
      await set(false);
      const before = await savedState();
      for (let i = 0; i < 2; i += 1) {
        const refused = await read();
        expect(refused.data).toBeUndefined();
        expect(refused.raw).not.toContain('canContinue');
        if (to === 'blocked') {
          expect(refused).toMatchObject({
            status: 403,
            error: { data: { reason: 'account_blocked' } },
          });
        } else {
          // Their session is refused first.
          expect([401, 403]).toContain(refused.status);
        }
      }
      // The status in a refresh reply follows the same rule, even without a session.
      for (const kind of ['identity', 'contract'] as const) {
        await expect(readMyProofView(database.db, expert.id, kind)).rejects.toMatchObject({
          reason: 'account_blocked',
        });
      }
      await expect(
        readMyProof(database.db, expert.id, { signingAvailable: false }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', reason: 'account_blocked' });
      expect(await savedState()).toEqual(before);

      await set(true);
      expect((await read()).status).toBe(200);
    },
  );

  it('is still shown to a paused expert, as before', async () => {
    const { expert } = await startedExpert();
    await database.db
      .update(expertProfiles)
      .set({ poolStatus: 'paused' })
      .where(eq(expertProfiles.userId, expert.id));
    expect(await mine(expert.browser)).toMatchObject({ state: 'open', canContinue: true });
    expect((await refresh(expert.browser)).data).toMatchObject({ state: 'waiting' });
  });

  it('is never shown for an erased expert', async () => {
    const { expert } = await startedExpert();
    await database.db.transaction(
      (tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }),
      { isolationLevel: 'read committed' },
    );
    expect((await expert.browser.query('expert', 'onboarding.myProof')).status).toBe(401);
    await expect(
      readMyProof(database.db, expert.id, { signingAvailable: false }),
    ).rejects.toMatchObject({ reason: 'account_blocked' });
  });

  it('is nothing for unsent or new work once they are blocked', async () => {
    const fresh = await signedIn('expert');
    await addApplication(fresh.id, ['identity']);
    await database.db.update(applicationSteps).set({ status: 'available' });
    expect(await mine(fresh.browser)).toMatchObject({ state: 'none', nextAction: 'start' });
    await block(fresh.id);
    expect(await viewOf(fresh.id)).toMatchObject({ state: 'none', nextAction: 'none' });

    const unsent = await signedIn('expert');
    await addApplication(unsent.id);
    vi.spyOn(fakeIdentity(), 'createSession').mockRejectedValueOnce(new Error('lost request'));
    expect((await unsent.browser.mutate('expert', 'onboarding.startIdentity')).status).toBe(503);
    expect(await mine(unsent.browser)).toMatchObject({ state: 'starting', nextAction: 'start' });
    await block(unsent.id);
    expect(await viewOf(unsent.id)).toMatchObject({ state: 'starting', nextAction: 'none' });
  });

  it('after a refresh, comes from one moment, even if a result is saved between reads', async () => {
    const { expert, check } = await startedExpert();
    await refresh(expert.browser);
    // The work is already waiting, so only the reply's own status reads proof.
    betweenReads.run = async () => {
      betweenReads.run = null;
      await fakeIdentity().resolve(check.providerReference, { status: 'approved' });
      await refreshIdentity(providerDeps(), expert.id);
    };
    const reply = await refresh(expert.browser);
    expect(betweenReads.run).toBeNull();
    expect(await checks(expert.id)).toMatchObject([{ status: 'approved' }]);
    expect(reply.data).toMatchObject({ state: 'waiting', nextAction: 'check_again' });
    expect(await mine(expert.browser)).toMatchObject({ state: 'current' });
  });
});

describe('retrying a save', () => {
  type Failure = '40P01' | '40001' | 'link change';

  it.each<{ failures: Failure[]; tries: number; ends: 'saved' | 'stale_state' | 'failed' }>([
    { failures: ['40P01', 'link change'], tries: 3, ends: 'saved' },
    { failures: ['link change', '40001'], tries: 3, ends: 'saved' },
    { failures: ['40P01', 'link change', '40001', '40P01'], tries: 3, ends: 'failed' },
    { failures: ['40P01', '40001', 'link change', '40P01'], tries: 3, ends: 'stale_state' },
    { failures: Array<Failure>(9).fill('link change'), tries: 3, ends: 'stale_state' },
  ])('tries at most 3 times in total: $failures ends as $ends', async (test) => {
    const expert = await insertUser(database.db, 'expert');
    const { applicationLifecycle } = target.deps.seams;
    let tries = 0;
    const save = retryingWrite(database.db)(async (tx) => {
      const failure = test.failures[tries];
      tries += 1;
      if (failure === 'link change') {
        // The second read, after the locks, finds an application the first didn't.
        let reads = 0;
        await lockExpertWork(
          tx,
          {
            ...applicationLifecycle,
            listOnboarding: () =>
              Promise.resolve(reads++ === 0 ? [] : [{ id: newId(), projectId: null }]),
          },
          { expertId: expert.id },
        );
      } else if (failure !== undefined) {
        await tx.execute(
          sql.raw(`DO $$ BEGIN RAISE EXCEPTION 'test' USING ERRCODE = '${failure}'; END $$`),
        );
      }
      return 'saved';
    });
    const ended = await save.catch((error: unknown) =>
      error instanceof AppError && error.reason === 'stale_state' ? error.reason : 'failed',
    );
    expect({ tries, ended }).toEqual({ tries: test.tries, ended: test.ends });
  });
});

describe('saving each part of an identity check', () => {
  async function newExpert() {
    const expert = await signedIn('expert');
    const applicationId = await addApplication(expert.id);
    return { expert, applicationId };
  }

  /** Runs `after` on the nth write, either before it commits or once it has. */
  function interrupted(nth: number, when: 'rollback' | 'lost reply') {
    const deps = providerDeps();
    const { write } = deps;
    let calls = 0;
    deps.write = async (work) => {
      calls += 1;
      const fails = calls === nth;
      const result = await write(async (tx) => {
        const value = await work(tx);
        if (fails && when === 'rollback') throw new Error('interrupted');
        return value;
      });
      if (fails && when === 'lost reply') throw new Error('interrupted');
      return result;
    };
    return deps;
  }

  it('undoes a whole start, and never calls the provider', async () => {
    const { expert } = await newExpert();
    const create = vi.spyOn(fakeIdentity(), 'createSession');
    const before = await savedState();
    await expect(startIdentity(interrupted(1, 'rollback'), expert.id)).rejects.toThrow(
      'interrupted',
    );
    expect(create).not.toHaveBeenCalled();
    expect(await savedState()).toEqual(before);
    await startIdentity(providerDeps(), expert.id);
    expect(await operations(expert.id)).toMatchObject([{ state: 'open' }]);
  });

  it('undoes a whole link, and the next start uses the same work', async () => {
    const { expert } = await newExpert();
    await expect(startIdentity(interrupted(2, 'rollback'), expert.id)).rejects.toThrow(
      'interrupted',
    );
    const [unsent] = await operations(expert.id);
    expect(unsent).toMatchObject({ state: 'creating', url: null, identityVerificationId: null });
    expect(await checks(expert.id)).toEqual([]);
    expect(await providerEvents(expert.id)).toEqual([]);
    await startIdentity(providerDeps(), expert.id);
    expect(await operations(expert.id)).toMatchObject([{ id: unsent?.id, state: 'open' }]);
  });

  it.each([
    { part: 'start', nth: 1 },
    { part: 'link', nth: 2 },
  ])('keeps one check if the reply to the $part commit is lost', async ({ nth }) => {
    const { expert } = await newExpert();
    await expect(startIdentity(interrupted(nth, 'lost reply'), expert.id)).rejects.toThrow(
      'interrupted',
    );
    const [kept] = await operations(expert.id);
    const { url } = await startIdentity(providerDeps(), expert.id);
    expect(await operations(expert.id)).toMatchObject([{ id: kept?.id, state: 'open', url }]);
    expect(await checks(expert.id)).toHaveLength(1);
    expect((await providerEvents(expert.id)).map(({ type }) => type)).toEqual(['identity.started']);
    expect(await cleanups(kept?.id ?? '')).toEqual([]);
  });

  it('keeps one result if the reply to its commit is lost', async () => {
    const { expert, check, applicationId } = await startedExpert();
    await fakeIdentity().resolve(check.providerReference, { status: 'approved' });
    // The first write checks the account. The second saves the result.
    await expect(refreshIdentity(interrupted(2, 'lost reply'), expert.id)).rejects.toThrow(
      'interrupted',
    );
    const before = await savedState();
    await refreshIdentity(providerDeps(), expert.id);
    expect(await savedState()).toEqual(before);
    expect(await checks(expert.id)).toMatchObject([{ status: 'approved' }]);
    expect(await stepStates(applicationId)).toEqual(['passed', 'available']);
  });

  it('as the last step, makes every application ready, or none if one fails', async () => {
    const { db } = database;
    const expert = await signedIn('expert');
    const ops = await insertUser(db, 'ops');
    const now = new Date();
    const [templateId, templateVersionId, fileId] = [newId(), newId(), newId()];
    const sha256 = 'a'.repeat(64);
    await db
      .insert(contractTemplates)
      .values({ id: templateId, key: 'msa', name: 'MSA', createdBy: ops.id });
    await db.insert(contractTemplateVersions).values({
      id: templateVersionId,
      templateId,
      version: 1,
      body: 'Terms',
      publishedAt: now,
      createdBy: ops.id,
    });
    await db.insert(files).values({
      id: fileId,
      ownerUserId: expert.id,
      kind: 'contract',
      storageKey: `document/contracts/${fileId}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 1,
      sha256,
      uploadedAt: now,
    });
    await db.insert(contracts).values({
      expertId: expert.id,
      templateId,
      templateVersionId,
      status: 'signed',
      signedAt: now,
      signedFileId: fileId,
      signedSha256: sha256,
    });
    // These jobs have no project, so they need no project consent.
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const applicationId = await addApplication(expert.id, ['identity']);
      ids.push(applicationId);
      await db.insert(offers).values({
        applicationId,
        status: 'accepted',
        rateMinor: 1_000,
        currency: 'GBP',
        rateUnit: 'hour',
        sentAt: now,
        respondedAt: now,
        createdBy: ops.id,
      });
    }
    const statuses = async () =>
      (
        await db
          .select({ status: applications.status })
          .from(applications)
          .where(eq(applications.expertId, expert.id))
      ).map(({ status }) => status);

    await startIdentity(providerDeps(), expert.id);
    const [check] = await checks(expert.id);
    await fakeIdentity().resolve(check?.providerReference ?? '', { status: 'approved' });
    const before = await savedState();
    const deps = providerDeps();
    const { advance } = deps.lifecycle;
    const advanced: string[] = [];
    deps.lifecycle = {
      ...deps.lifecycle,
      advance: async (tx, input) => {
        if (advanced.length === 1) throw new Error('interrupted');
        const status = await advance(tx, input);
        advanced.push(status);
        return status;
      },
    };
    await expect(refreshIdentity(deps, expert.id)).rejects.toThrow('interrupted');
    expect(advanced).toEqual(['ready']);
    expect(await savedState()).toEqual(before);
    expect(await statuses()).toEqual(['onboarding', 'onboarding', 'onboarding']);

    await refreshIdentity(providerDeps(), expert.id);
    expect(await statuses()).toEqual(['ready', 'ready', 'ready']);
    expect(ids).toHaveLength(3);
  });
});

// This file never replaces `connectedOfferTerms`, so this is the real reader.
const signingIsOn = connectedOfferTerms({} as never) !== null;
describe('starting a contract while signing is off', () => {
  // The local demo turns signing on, so this only runs when signing is really off.
  it.skipIf(signingIsOn)('always gets the same refusal, and nothing else happens', async () => {
    expect(connectedOfferTerms(target.deps.seams)).toBeNull();
    const output: string[] = [];
    target = createTestApp(database.db, {
      log: createLogger('api', { write: (message) => output.push(message) }),
    });
    const expert = await signedIn('expert');
    await addApplication(expert.id, ['contract']);
    const { esign, blob } = target.deps.ports;
    const spies = [
      vi.spyOn(esign, 'createEnvelope'),
      vi.spyOn(esign, 'getStatus'),
      vi.spyOn(esign, 'cleanup'),
      vi.spyOn(blob, 'head'),
      vi.spyOn(blob, 'get'),
      vi.spyOn(blob, 'put'),
    ];
    const before = await savedState();
    const contractsBefore = await database.db.select().from(contracts).orderBy(contracts.id);
    output.length = 0;
    // More than the rate limit, so it would be refused differently if they were counted.
    for (let call = 0; call < 25; call += 1) {
      expect(await expert.browser.mutate('expert', 'onboarding.startContract')).toMatchObject({
        status: 412,
        error: {
          message: 'Signing isn’t available right now.',
          data: { reason: 'signing_unavailable' },
        },
      });
    }
    expect(await savedState()).toEqual(before);
    expect(await database.db.select().from(contracts).orderBy(contracts.id)).toEqual(
      contractsBefore,
    );
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    const levels = output.map((line) => (JSON.parse(line) as { level: unknown }).level);
    expect(levels.length).toBeGreaterThan(0);
    for (const level of levels) expect(['error', 50]).not.toContain(level);

    // The refusal doesn't stop them checking for an answer.
    expect((await expert.browser.mutate('expert', 'onboarding.refreshContract')).status).toBe(200);
  });
});

describe('which account a request was meant for', () => {
  const changed = {
    status: 409,
    error: {
      message: 'You’re signed in to a different account. Reload the page.',
      data: { reason: 'account_changed' },
    },
  };

  it.each(ACCOUNT_ROUTES)('%s %s accepts only one valid ID', async (method, path) => {
    const { browser, id } = await signedIn('expert');
    const other = await signedIn('expert');
    const before = await savedState();
    for (const input of [
      {},
      { expectedExpertId: null },
      { expectedExpertId: '' },
      { expectedExpertId: 'not-an-id' },
      { expectedExpertId: [id] },
      { expectedExpertId: id, expertId: other.id },
      { expertId: id },
    ]) {
      const refused = await browser[method]('expert', path, input);
      expect(refused, JSON.stringify(input)).toMatchObject({
        status: 400,
        error: { data: { reason: 'invalid_input' } },
      });
    }
    // With no input at all, as an old page would send.
    const old = new TestBrowser(target);
    for (const [name, value] of browser.cookies) old.cookies.set(name, value);
    expect((await old[method]('expert', path)).status).toBe(400);
    expect(await savedState()).toEqual(before);
  });

  it.skipIf(signingIsOn)(
    'is checked before signing being off, and isn’t counted or logged as an error',
    async () => {
      expect(connectedOfferTerms(target.deps.seams)).toBeNull();
      const output: string[] = [];
      target = createTestApp(database.db, {
        log: createLogger('api', { write: (message) => output.push(message) }),
      });
      const [a, b] = [await signedIn('expert'), await signedIn('expert')];
      await addApplication(b.id);
      const before = await savedState();
      output.length = 0;
      for (const [method, path] of ACCOUNT_ROUTES) {
        // More than Start's limit.
        for (let call = 0; call < 25; call += 1) {
          const refused = await b.browser[method]('expert', path, { expectedExpertId: a.id });
          expect(refused, path).toMatchObject(changed);
          expect(refused.data).toBeUndefined();
          expect(refused.raw).not.toContain(a.id);
          expect(refused.raw).not.toContain(b.id);
        }
      }
      expect(await savedState()).toEqual(before);
      const levels = output.map((line) => (JSON.parse(line) as { level: unknown }).level);
      expect(levels.length).toBeGreaterThan(0);
      for (const level of levels) expect(['error', 50]).not.toContain(level);

      // The right account still gets signing's own answer.
      expect(
        (await b.browser.mutate('expert', 'onboarding.startContract')).error?.data.reason,
      ).toBe('signing_unavailable');
    },
  );

  it('is checked before the account’s status, and never replaces that check', async () => {
    const [a, b] = [await signedIn('expert'), await signedIn('expert')];
    const setPool = (poolStatus: 'blocked' | 'paused') =>
      database.db.update(expertProfiles).set({ poolStatus }).where(eq(expertProfiles.userId, b.id));
    await setPool('blocked');
    const read = (id: string) =>
      b.browser.query('expert', 'onboarding.myProof', { expectedExpertId: id });
    expect(await read(a.id)).toMatchObject(changed);
    expect((await read(b.id)).error?.data.reason).toBe('account_blocked');
    await setPool('paused');
    expect((await read(b.id)).status).toBe(200);
    expect(await read(a.id)).toMatchObject(changed);
  });

  it('is the same after signing in again, and in either letter case', async () => {
    const { browser, id, email } = await signedIn('expert');
    expect((await browser.signIn('expert', email)).status).toBe(200);
    for (const expectedExpertId of [id, id.toUpperCase()]) {
      for (const [method, path] of ACCOUNT_ROUTES) {
        const reply = await browser[method]('expert', path, { expectedExpertId });
        expect(reply.error?.data.reason, path).not.toBe('account_changed');
        expect(reply.status, path).not.toBe(400);
      }
    }
  });
});

describe('who can use identity checks', () => {
  it('only accepts a session on its own site', async () => {
    const { expert, operation } = await startedExpert();
    const ops = await signedIn('ops');
    for (const path of ['startIdentity', 'refreshIdentity']) {
      const name = `onboarding.${path}`;
      expect((await ops.browser.mutate('expert', name)).status, path).toBe(401);
      expect((await expert.browser.mutate('ops', name)).status, path).toBe(401);
      // Copying the cookie to the other site's name doesn't help either.
      const copied = new TestBrowser(target);
      copied.cookies.set(
        'aptura_session_expert',
        ops.browser.cookies.get('aptura_session_ops') ?? '',
      );
      expect((await copied.mutate('expert', name)).status, path).toBe(403);
    }
    expect(await operations(expert.id)).toEqual([operation]);
    expect(await operations(ops.id)).toEqual([]);
  });

  it('never calls a service from the routes that are off', async () => {
    const { expert, operation } = await startedExpert();
    const ops = await signedIn('ops');
    vi.mocked(reopenOperation).mockClear();
    vi.mocked(downloadAgreement).mockClear();
    const before = await savedState();
    const reopen = { operationId: operation.id, reason: 'A clearer photo is on its way' };
    expect(await ops.browser.mutate('ops', 'onboarding.reopenOperation', reopen)).toMatchObject(
      routeIsOff,
    );
    expect(
      await expert.browser.mutate('expert', 'onboarding.downloadAgreement', {
        source: 'offer',
        id: newId(),
      }),
    ).toMatchObject(routeIsOff);
    expect(reopenOperation).not.toHaveBeenCalled();
    expect(downloadAgreement).not.toHaveBeenCalled();
    expect(await savedState()).toEqual(before);
  });

  it('requires the right role, and ignores any expert ID from the browser', async () => {
    const { expert, operation } = await startedExpert();
    const ops = await signedIn('ops');
    const other = await signedIn('expert');
    const signedOut = new TestBrowser(target);
    for (const path of ['startIdentity', 'refreshIdentity']) {
      expect((await signedOut.mutate('expert', `onboarding.${path}`)).status).toBe(401);
      expect((await ops.browser.mutate('ops', `onboarding.${path}`)).status).toBe(403);
      const forged = await other.browser.mutate('expert', `onboarding.${path}`, {
        expectedExpertId: other.id,
        expertId: expert.id,
      });
      expect(forged.status, path).toBe(400);
    }
    expect((await signedOut.query('expert', 'onboarding.myProof')).status).toBe(401);
    expect((await ops.browser.query('ops', 'onboarding.myProof')).status).toBe(403);
    expect((await refresh(other.browser)).data).toMatchObject({ state: 'none' });

    expect(
      (await expert.browser.query('expert', 'onboarding.expertProof', { expertId: expert.id }))
        .status,
    ).toBe(403);
    expect(
      await ops.browser.query('ops', 'onboarding.expertProof', { expertId: ops.id }),
    ).toMatchObject({ status: 404, error: { data: { reason: 'not_found' } } });
    expect(await operations(expert.id)).toEqual([operation]);

    // The fake page only opens for its owner.
    const ref = { ref: `fake-idv-${operation.id}` };
    expect((await expert.browser.query('expert', 'fakeProviders.identity.get', ref)).status).toBe(
      200,
    );
    expect((await other.browser.query('expert', 'fakeProviders.identity.get', ref)).status).toBe(
      404,
    );
  });

  it('two people starting the same check get one operation and one link', async () => {
    const expert = await signedIn('expert');
    await addApplication(expert.id);
    const [first, second] = await withTestReplica(database.db, expert.browser, (replica) =>
      Promise.all([
        expert.browser.mutate<{ url: string }>('expert', 'onboarding.startIdentity'),
        replica.mutate<{ url: string }>('expert', 'onboarding.startIdentity', {
          expectedExpertId: expert.id,
        }),
      ]),
    );
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.data).toEqual(second.data);
    expect(await operations(expert.id)).toHaveLength(1);
    expect(await checks(expert.id)).toHaveLength(1);
    expect((await providerEvents(expert.id)).map(({ type }) => type)).toEqual(['identity.started']);
  });
});

describe('cleaning up an identity check', () => {
  async function deliver(operationId: string) {
    const handle = buildJobHandlers(target.deps)['pipeline.cleanup_provider'];
    if (handle === undefined) throw new Error('Missing cleanup job');
    await handle({ operationId }, { jobId: newId(), messageId: newId(), attempt: 1 });
  }

  it('is safe to repeat, and leaves live work alone', async () => {
    const { operation, check } = await startedExpert();
    const clean = vi.spyOn(fakeIdentity(), 'cleanup');
    await deliver(newId());
    await deliver(operation.id);
    expect(clean).not.toHaveBeenCalled();
    expect(await fakeIdentity().getSession(check.providerReference)).toBeDefined();

    await database.db
      .update(providerOperations)
      .set({ state: 'cancelled', url: null, endedAt: new Date() })
      .where(eq(providerOperations.id, operation.id));
    await deliver(operation.id);
    await deliver(operation.id);
    expect(clean.mock.calls).toEqual([[operation.id], [operation.id]]);
    expect(await fakeIdentity().getSession(check.providerReference)).toBeUndefined();
  });

  it('fails if the provider does, so the queue tries again, and changes no saved work', async () => {
    const { operation, check } = await startedExpert();
    await database.db
      .update(providerOperations)
      .set({ state: 'cancelled', url: null, endedAt: new Date() })
      .where(eq(providerOperations.id, operation.id));
    const before = await savedState();
    vi.spyOn(fakeIdentity(), 'cleanup').mockRejectedValueOnce(new Error('private detail'));
    // The job runner wraps the error and leaves out its details.
    await expect(deliver(operation.id)).rejects.toThrow('job failed: AppError');
    expect(await savedState()).toEqual(before);
    expect(await fakeIdentity().getSession(check.providerReference)).toBeDefined();
    await deliver(operation.id);
    expect(await fakeIdentity().getSession(check.providerReference)).toBeUndefined();
  });

  // Direct SQL ends the work, so this doesn't test real cancellation or its
  // locks. Nothing in the app cancels this work yet.
  it('is queued if the saved work has already ended when a reply arrives', async () => {
    const expert = await signedIn('expert');
    await addApplication(expert.id);
    const create = fakeIdentity().createSession.bind(fakeIdentity());
    vi.spyOn(fakeIdentity(), 'createSession').mockImplementationOnce(async (input) => {
      const session = await create(input);
      await database.db
        .update(providerOperations)
        .set({ state: 'cancelled', endedAt: new Date() })
        .where(eq(providerOperations.id, input.operationId));
      return session;
    });
    const late = await expert.browser.mutate('expert', 'onboarding.startIdentity');
    expect(late).toMatchObject({ status: 409, error: { data: { reason: 'stale_state' } } });
    const [operation] = await operations(expert.id);
    if (operation === undefined) throw new Error('Missing operation');
    expect(operation).toMatchObject({ state: 'cancelled', url: null });
    expect(await checks(expert.id)).toEqual([]);
    expect(await cleanups(operation.id)).toHaveLength(1);
  });
});
