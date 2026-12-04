import {
  applications,
  assessments,
  assessmentVersions,
  contracts,
  files,
  identityVerifications,
  jobs,
  jobSteps,
  newId,
  projects,
  rateLimits,
  users,
  type Db,
  type StepKind,
} from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DetailsInput } from '../expert-details.js';
import { runResetCommand } from '../../demo-reset.js';
import {
  createTestApp,
  insertAccount,
  TEST_PASSWORD,
  TestBrowser,
  type TestApp,
} from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { deliver } from '../../testing/ready-world.js';
import { startApplication, submitApplication } from '../../modules/applications/submission.js';
import { resetDemo, type ResetRequest } from './reset.js';
import type { Stage } from './stages.js';

/*
 * Each step back must leave the database exactly as it was when the journey
 * first reached that stage. The journey runs through the app's own code, then
 * the reset walks it back one stage at a time and compares whole-database
 * snapshots.
 */

const database = useTestDatabase();
let target: TestApp;

beforeAll(async () => {
  await seed(database.db, { password: TEST_PASSWORD });
  target = createTestApp(database.db);
});
afterAll(() => target?.app.close());

// ---- Whole-database snapshots ----------------------------------------------------

/** Request bookkeeping and timestamps that move on every write. */
const SKIP_TABLES = new Set(['rate_limits', 'sessions', 'processed_jobs', 'recovery_leases']);
const SKIP_COLUMNS = new Set(['updated_at', 'status_changed_at']);
/** Not moved back on purpose: see the notes the reset prints. */
const SKIP_FIELDS: Record<string, string[]> = {};
/** The project's staffing counter row: kept on purpose, see the reset's notes. */
SKIP_TABLES.add('project_staffing_state');

async function snapshot(db: Db): Promise<Record<string, string[]>> {
  const tables = await db.execute<{ name: string }>(sql`
    SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`);
  const result: Record<string, string[]> = {};
  for (const { name } of tables) {
    if (SKIP_TABLES.has(name)) continue;
    const drop = [...SKIP_COLUMNS, ...(SKIP_FIELDS[name] ?? [])];
    const rows = await db.execute<{ row: string }>(
      sql.raw(
        `SELECT (to_jsonb(t) - ARRAY[${drop.map((c) => `'${c}'`).join(',')}]::text[])::text AS row FROM public."${name}" t`,
      ),
    );
    result[name] = rows.map(({ row }) => row).sort();
  }
  return result;
}

/** Only the tables that differ, so a failure shows the rows that are off. */
function differences(before: Record<string, string[]>, after: Record<string, string[]>) {
  const out: Record<string, { missing: string[]; extra: string[] }> = {};
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[name] ?? [];
    const b = after[name] ?? [];
    const missing = a.filter((row) => !b.includes(row));
    const extra = b.filter((row) => !a.includes(row));
    if (missing.length + extra.length > 0) out[name] = { missing, extra };
  }
  return out;
}

async function guardModes(db: Db) {
  return db.execute<{ name: string; mode: string }>(sql`
    SELECT tgrelid::regclass::text || '.' || tgname AS name, tgenabled AS mode
    FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1`);
}

const reset = (request: ResetRequest) => resetDemo(database.db, request, { apply: true });

// ---- The journey, through the app's own code -----------------------------------------

const content = {
  schemaVersion: 1,
  kind: 'quiz',
  instructions: 'Choose the best answers.',
  items: [
    {
      id: 'first',
      type: 'single',
      prompt: 'Which one?',
      points: 1,
      options: ['a', 'b', 'c'].map((id) => ({ id, text: `Choice ${id}` })),
      correctOptionIds: ['b'],
    },
  ],
};
const details: DetailsInput = {
  legalName: 'Riley Reset',
  phone: '+44 20 7946 0958',
  countryCode: 'GB',
  timezone: 'Europe/London',
  linkedinUrl: 'https://www.linkedin.com/in/riley-example',
  weeklyHoursAvailable: 20,
  hourlyRate: { minor: 5000, currency: 'GBP' },
};
const inDays = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

async function ok<T>(call: Promise<{ status: number; data: T | undefined; raw: string }>) {
  const reply = await call;
  expect(reply.status, reply.raw).toBe(200);
  if (reply.data === undefined) throw new Error(reply.raw);
  return reply.data;
}

/** A published job on the seeded active project: CV, details, quiz, identity, contract. */
async function makeJob(opsId: string) {
  const { db } = database;
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.name, 'Financial model evaluation'));
  if (project === undefined) throw new Error('The seeded project is missing');
  const assessmentId = newId();
  await db.insert(assessments).values({
    id: assessmentId,
    kind: 'quiz',
    title: 'Reset quiz',
    status: 'active',
    createdBy: opsId,
  });
  await db.insert(assessmentVersions).values({
    assessmentId,
    version: 1,
    content,
    passScore: 60,
    maxAttempts: 2,
    retakeCooldownHours: 0,
    timeLimitSeconds: 900,
    resultValidDays: 365,
    publishedAt: new Date(),
    createdBy: opsId,
  });
  const jobId = newId();
  await db.insert(jobs).values({
    id: jobId,
    projectId: project.id,
    title: `Reset reviewer ${jobId.slice(0, 8)}`,
    description: 'Review made-up models.',
    status: 'published',
    publishedAt: new Date(),
    createdBy: opsId,
  });
  const kinds: StepKind[] = ['cv', 'details', 'assessment', 'identity', 'contract'];
  for (const [index, kind] of kinds.entries()) {
    await db.insert(jobSteps).values({
      jobId,
      position: index + 1,
      kind,
      assessmentId: kind === 'assessment' ? assessmentId : null,
    });
  }
  return { jobId, projectId: project.id };
}

/** Runs the demo journey, saving a snapshot as it reaches each stage. */
async function journey(options: { until?: Stage } = {}) {
  const { db } = database;
  await db.delete(rateLimits);
  const ops = await insertAccount(db, 'ops');
  const opsBrowser = new TestBrowser(target);
  await ok(opsBrowser.signIn('ops', ops.email));
  const { jobId, projectId } = await makeJob(ops.id);
  const expert = await insertAccount(db, 'expert');
  const browser = new TestBrowser(target);
  await ok(browser.signIn('expert', expert.email));
  const snaps = new Map<Stage, Record<string, string[]>>();
  const reached = async (stage: Stage) => {
    snaps.set(stage, await snapshot(db));
    return stage === options.until;
  };
  if (await reached('start')) return { expert, snaps, browser };

  // Details and a checked CV, then the application.
  await ok(browser.mutate('expert', 'experts.saveMyDetails', details));
  const cvId = newId();
  await db.insert(files).values({
    id: cvId,
    ownerUserId: expert.id,
    kind: 'cv',
    storageKey: `test/${cvId}`,
    contentType: 'text/plain',
    sizeBytes: 8,
    uploadedAt: new Date(),
    checkedAt: new Date(),
  });
  await target.deps.seams.cv.attachCv(db, { expertId: expert.id, fileId: cvId });
  const deps = { db, env: target.deps.env, deadline: undefined };
  const { applicationId } = await startApplication(deps, expert.id, { jobId });
  if (await reached('draft')) return { expert, snaps, applicationId, browser };

  await submitApplication(deps, expert.id, {
    applicationId,
    revision: 1,
    cvFileId: cvId,
    details,
  });
  if (await reached('in_assessment')) return { expert, snaps, applicationId, browser };

  const [quizStep] = await db.execute<{ id: string }>(sql`
    SELECT s.id FROM application_steps s JOIN job_steps j ON j.id = s.job_step_id
    WHERE s.application_id = ${applicationId} AND j.kind = 'assessment'`);
  const step = { kind: 'application_step', applicationStepId: quizStep?.id };
  const started = await ok(
    browser.mutate<{ attemptId: string }>('expert', 'assessments.delivery.start', {
      target: step,
      requestId: newId(),
    }),
  );
  await ok(
    browser.mutate('expert', 'assessments.delivery.saveAnswers', {
      attemptId: started.attemptId,
      saveId: newId(),
      baseRevision: 0,
      changes: { first: { type: 'choices', optionIds: ['b'] } },
    }),
  );
  await ok(
    browser.mutate('expert', 'assessments.delivery.submit', {
      attemptId: started.attemptId,
      revision: 1,
    }),
  );
  await deliver(db, started.attemptId);
  if (await reached('assessed')) return { expert, snaps, applicationId, browser };

  await ok(opsBrowser.mutate('ops', 'applications.pass', { applicationId }));
  if (await reached('passed')) return { expert, snaps, applicationId, browser };

  await ok(
    opsBrowser.mutate('ops', 'onboarding.sendOffer', {
      applicationId,
      terms: {
        rateMinor: 5000,
        currency: 'GBP',
        rateUnit: 'hour',
        hoursPerWeek: 20,
        startsOn: inDays(30),
        message: 'Made-up offer.',
        expiresInDays: 7,
      },
    }),
  );
  if (await reached('offered')) return { expert, snaps, applicationId, browser };

  const [offer] = await ok(
    browser.query<
      { id: string; agreement?: { requirementsRevision: number; agreementHash: string } }[]
    >('expert', 'onboarding.myOffers'),
  );
  if (offer === undefined) throw new Error('No offer');
  await ok(
    browser.mutate('expert', 'onboarding.respondToOffer', {
      offerId: offer.id,
      response: 'accept',
      requirementsRevision: offer.agreement?.requirementsRevision ?? null,
      agreementHash: offer.agreement?.agreementHash,
    }),
  );
  if (await reached('onboarding')) return { expert, snaps, applicationId, browser };

  const own = { expectedExpertId: expert.id };
  await ok(browser.mutate('expert', 'onboarding.startIdentity', own));
  const [check] = await db
    .select({ ref: identityVerifications.providerReference })
    .from(identityVerifications)
    .where(eq(identityVerifications.expertId, expert.id));
  await ok(
    browser.mutate('expert', 'fakeProviders.identity.resolve', {
      ref: check?.ref,
      answerId: newId(),
      outcome: 'approved',
    }),
  );
  await ok(browser.mutate('expert', 'onboarding.refreshIdentity', own));
  if (await reached('identity')) return { expert, snaps, applicationId, browser };

  await ok(browser.mutate('expert', 'onboarding.startContract', own));
  const [contract] = await db
    .select({ ref: contracts.esignReference })
    .from(contracts)
    .where(eq(contracts.expertId, expert.id));
  const ref = contract?.ref;
  const envelope = await ok(
    browser.query<{ signerName: string }>('expert', 'fakeProviders.esign.get', { ref }),
  );
  await ok(
    browser.mutate('expert', 'fakeProviders.esign.sign', {
      ref,
      answerId: newId(),
      signature: envelope.signerName,
    }),
  );
  await ok(browser.mutate('expert', 'onboarding.refreshContract', own));
  expect(await statusOf(applicationId)).toBe('ready');
  if (await reached('ready')) return { expert, snaps, applicationId, browser };

  const preview = await ok(
    opsBrowser.query<{ result: { expected: unknown } }>('ops', 'staffing.preview', {
      projectId,
      expertId: expert.id,
    }),
  );
  await ok(
    opsBrowser.mutate('ops', 'staffing.assign', {
      projectId,
      expertId: expert.id,
      expected: preview.result.expected,
    }),
  );
  expect(await statusOf(applicationId)).toBe('staffed');
  await reached('staffed');
  return { expert, snaps, applicationId, browser };
}

async function statusOf(applicationId: string) {
  const [row] = await database.db
    .select({ status: applications.status })
    .from(applications)
    .where(eq(applications.id, applicationId));
  return row?.status;
}

// ---- Tests ------------------------------------------------------------------------------

describe('one step back', () => {
  let walk: Awaited<ReturnType<typeof journey>>;
  let modes: Awaited<ReturnType<typeof guardModes>>;
  beforeAll(async () => {
    modes = await guardModes(database.db);
    walk = await journey();
  }, 60_000);

  // In order: each test moves the same application back one more stage.
  it.each<Stage>([
    'ready',
    'identity',
    'onboarding',
    'offered',
    'passed',
    'assessed',
    'in_assessment',
    'draft',
    'start',
  ])('--back 1 returns to %s exactly as the app left it', async (stage) => {
    const result = await reset({ kind: 'one', email: walk.expert.email, back: 1 });
    expect(result.lines[0]).toMatch(new RegExp(`-> ${stage}$`));
    expect(differences(walk.snaps.get(stage) ?? {}, await snapshot(database.db))).toEqual({});
  });

  it('turns every guard trigger back on in its old mode', async () => {
    expect(await guardModes(database.db)).toEqual(modes);
  });

  it('undoes an offer decline first', async () => {
    const { expert, snaps, browser } = await journey({ until: 'offered' });
    const [offer] = await ok(
      browser.query<{ id: string; agreement?: { requirementsRevision: number } }[]>(
        'expert',
        'onboarding.myOffers',
      ),
    );
    await ok(
      browser.mutate('expert', 'onboarding.respondToOffer', {
        offerId: offer?.id,
        response: 'decline',
        requirementsRevision: offer?.agreement?.requirementsRevision ?? null,
      }),
    );
    const result = await reset({ kind: 'one', email: expert.email, back: 1 });
    expect(result.lines[0]).toMatch(/: declined -> offered$/);
    // The decline overwrote the pass time. It comes back from the pass event,
    // which the database stamped a few milliseconds after the app's clock.
    const { applications: changed, ...rest } = differences(
      snaps.get('offered') ?? {},
      await snapshot(database.db),
    );
    expect(rest).toEqual({});
    const [before] = (changed?.missing ?? []).map((row) => JSON.parse(row));
    const [after] = (changed?.extra ?? []).map((row) => JSON.parse(row));
    expect({ ...after, decided_at: null }).toEqual({ ...before, decided_at: null });
    const drift = Date.parse(after.decided_at) - Date.parse(before.decided_at);
    expect(Math.abs(drift)).toBeLessThan(1000);
    expect(result.notes.join(' ')).toMatch(/pass time/);
  });
});

describe('--to start', () => {
  it('goes from staffed straight to just after sign-up', async () => {
    const { expert, snaps } = await journey();
    const result = await reset({ kind: 'one', email: expert.email, to: 'start' });
    expect(result.lines[0]).toMatch(/: staffed -> start$/);
    expect(differences(snaps.get('start') ?? {}, await snapshot(database.db))).toEqual({});
  });

  it('prints the same plan without --yes and saves nothing', async () => {
    const { expert, snaps } = await journey({ until: 'offered' });
    const printed: string[] = [];
    const code = await runResetCommand(['--email', expert.email, '--to', 'start'], {
      env: target.deps.env,
      db: database.db,
      print: (line) => printed.push(line),
    });
    expect(code).toBe(0);
    expect(printed[0]).toContain('DRY RUN');
    expect(printed.join('\n')).toMatch(/offered -> start/);
    expect(differences(snaps.get('offered') ?? {}, await snapshot(database.db))).toEqual({});
  });
});

describe('--all-demo', () => {
  it('changes nothing on a freshly seeded database', async () => {
    const before = await snapshot(database.db);
    await reset({ kind: 'all-demo', includeNew: false });
    expect(differences(before, await snapshot(database.db))).toEqual({});
  });

  it("restores Hugo's seeded journey and leaves everyone else alone", async () => {
    const { db } = database;
    // Remove earlier tests' journeys, so the baseline is the seed plus one new expert.
    await reset({ kind: 'all-demo', includeNew: true });
    const seeded = await snapshot(db);
    const other = await journey({ until: 'passed' });
    // Signing in is not a journey stage, so it happens before the baseline.
    await db.delete(rateLimits);
    const hugo = new TestBrowser(target);
    await ok(hugo.signIn('expert', 'hugo.almeida@example.com'));
    const baseline = await snapshot(db);

    // Hugo accepts his seeded offer, passes identity and signs, as in demo run 3.
    const [hugoUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, 'hugo.almeida@example.com'));
    const hugoId = hugoUser?.id ?? '';
    const [offer] = await ok(
      hugo.query<
        { id: string; agreement?: { requirementsRevision: number; agreementHash: string } }[]
      >('expert', 'onboarding.myOffers'),
    );
    await ok(
      hugo.mutate('expert', 'onboarding.respondToOffer', {
        offerId: offer?.id,
        response: 'accept',
        requirementsRevision: offer?.agreement?.requirementsRevision ?? null,
        agreementHash: offer?.agreement?.agreementHash,
      }),
    );
    const own = { expectedExpertId: hugoId };
    await ok(hugo.mutate('expert', 'onboarding.startIdentity', own));
    const [check] = await db
      .select({ ref: identityVerifications.providerReference })
      .from(identityVerifications)
      .where(
        and(
          eq(identityVerifications.expertId, hugoId),
          eq(identityVerifications.status, 'pending'),
        ),
      );
    await ok(
      hugo.mutate('expert', 'fakeProviders.identity.resolve', {
        ref: check?.ref,
        answerId: newId(),
        outcome: 'approved',
      }),
    );
    await ok(hugo.mutate('expert', 'onboarding.refreshIdentity', own));
    await ok(hugo.mutate('expert', 'onboarding.startContract', own));
    const [contract] = await db
      .select({ ref: contracts.esignReference })
      .from(contracts)
      .where(and(eq(contracts.expertId, hugoId), eq(contracts.status, 'sent')))
      .orderBy(asc(contracts.createdAt));
    const envelope = await ok(
      hugo.query<{ signerName: string }>('expert', 'fakeProviders.esign.get', {
        ref: contract?.ref,
      }),
    );
    await ok(
      hugo.mutate('expert', 'fakeProviders.esign.sign', {
        ref: contract?.ref,
        answerId: newId(),
        signature: envelope.signerName,
      }),
    );
    await ok(hugo.mutate('expert', 'onboarding.refreshContract', own));
    const [hugoApp] = await db
      .select({ id: applications.id, status: applications.status })
      .from(applications)
      .where(eq(applications.expertId, hugoId));
    expect(hugoApp?.status).toBe('ready');

    const result = await reset({ kind: 'all-demo', includeNew: false });
    expect(result.lines).toContain(
      'hugo.almeida@example.com / Clinical trial protocol reviewer: ready -> offered (seeded)',
    );
    expect(result.lines.join('\n')).toMatch(
      /Left alone \(pass --include-new to remove\): 1 new applications, 1 new experts, 1 new jobs/,
    );
    // Hugo now also has the final-demo DCF application. Completing his older
    // seeded journey legitimately reconciles that second path and emits its
    // immutable audit rows; the reset still restores the journey it owns.
    expect(Object.keys(differences(baseline, await snapshot(db))).sort()).toEqual([
      'application_steps',
      'events',
      'identity_verifications',
      'outbox_messages',
    ]);

    const removal = await reset({ kind: 'all-demo', includeNew: true });
    expect(removal.lines.join('\n')).toMatch(/new expert account deleted/);
    expect(await db.select().from(users).where(eq(users.id, other.expert.id))).toEqual([]);
    // What stays on purpose: the test's ops account, its quiz and sign-in history.
    const left = differences(seeded, await snapshot(db));
    expect(Object.keys(left).sort()).toEqual([
      'application_steps',
      'assessment_versions',
      'assessments',
      'events',
      'identity_verifications',
      'outbox_messages',
      'users',
    ]);
    for (const [name, { missing }] of Object.entries(left)) {
      if (name !== 'application_steps' && name !== 'identity_verifications') {
        expect(missing).toEqual([]);
      }
    }
    const rows = (name: string) => (left[name]?.extra ?? []).map((row) => JSON.parse(row));
    expect(rows('users').map((row) => row.role)).toEqual(['ops']);
    expect(new Set(rows('events').map((row) => row.type))).toEqual(
      new Set(['identity.cancelled', 'step.completed', 'step.reopened', 'user.signed_in']),
    );
    const signIns = new Set(rows('events').map((row) => row.id));
    for (const job of rows('outbox_messages')) expect(signIns.has(job.payload.eventId)).toBe(true);
  });
});

describe('safety', () => {
  it('refuses production and databases on other machines', async () => {
    const env = target.deps.env;
    const run = (changes: Partial<typeof env>) => {
      const printed: string[] = [];
      return runResetCommand(['--all-demo'], {
        env: { ...env, ...changes },
        db: database.db,
        print: (line) => printed.push(line),
      }).then((code) => ({ code, printed }));
    };
    expect(await run({ NODE_ENV: 'production' })).toEqual({
      code: 3,
      printed: ['demo:reset: demo:reset refuses to run in production.'],
    });
    expect(await run({ DATABASE_URL: 'postgres://u:p@db.example.com:5432/aptura' })).toEqual({
      code: 3,
      printed: ['demo:reset: demo:reset only runs on a local database or the approved AWS demo.'],
    });
  });

  it('checks its arguments before connecting', async () => {
    const printed: string[] = [];
    const code = await runResetCommand(['--email', 'a@example.com', '--to', 'nowhere'], {
      print: (line) => printed.push(line),
    });
    expect(code).toBe(2);
    expect(printed[0]).toBe('Unknown stage: nowhere');
  });
});
