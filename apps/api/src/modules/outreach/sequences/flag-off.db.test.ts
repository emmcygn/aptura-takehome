import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from '@aptura/domain';
import { outreachEnrollments, prospectSourceRecords, type Db } from '@aptura/db';
import { MemoryEmail } from '@aptura/ports';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from '@aptura/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { bindDemoHooks, bindRecoveryHooks } from '../../../core/module-hooks.js';
import { appRouterFor } from '../../../router.js';
import { createTestApp, insertAccount, TestBrowser, TEST_PASSWORD } from '../../../testing/app.js';
import { useTestDatabase } from '../../../testing/database.js';
import { silentLogger } from '../../../testing/logger.js';
import { handlers } from '../handlers.js';
import { resolveRoot } from '../identity.js';
import { deliverEmail, startOutreach, unsubscribe } from '../outreach.js';

/*
 * OUTREACH_SEQUENCES=off must leave the app exactly as it was: no routes, no worker
 * schedule, no seed, and not one read or write of the sequence tables, even while the
 * existing outreach flow (send, deliver, unsubscribe, sign up) runs end to end.
 */

const database = useTestDatabase();
let db: Db;

const SEQUENCE_TABLES = [
  schema.outreachBuilderTemplates,
  schema.outreachBuilderTemplateVersions,
  schema.outreachSequences,
  schema.outreachSequenceSteps,
  schema.outreachSequenceEnrollments,
  schema.outreachSequenceSends,
  schema.outreachSavedFilters,
].map((table) => getTableConfig(table).name);

const off = () => createTestApp(db).deps;
const on = () => createTestApp(db, { env: { OUTREACH_SEQUENCES: 'on' } }).deps;

/** Every scan, insert, update and delete Postgres counted on the sequence tables. */
async function sequenceTableActivity() {
  await db.execute(sql`SELECT pg_stat_force_next_flush()`);
  // Stats are flushed by other backends on their own schedule; give the pool's a moment.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await db.execute(sql`SELECT pg_stat_clear_snapshot()`);
  const rows = await db.execute<{ relname: string; touched: number }>(sql`
    SELECT relname,
      (coalesce(seq_scan, 0) + coalesce(idx_scan, 0) + n_tup_ins + n_tup_upd + n_tup_del)::int AS touched
    FROM pg_stat_user_tables
    WHERE relname IN (${sql.join(
      SEQUENCE_TABLES.map((name) => sql`${name}`),
      sql`, `,
    )})
    ORDER BY relname`);
  return Object.fromEntries(rows.map(({ relname, touched }) => [relname, touched]));
}

beforeAll(async () => {
  db = database.db;
});

describe('OUTREACH_SEQUENCES=off', () => {
  it('is the default', () => {
    expect(off().env.OUTREACH_SEQUENCES).toBe('off');
  });

  it('registers no sequence procedures', () => {
    const procedures = (env: { OUTREACH_SEQUENCES: 'on' | 'off' }) =>
      Object.keys(appRouterFor(env)._def.procedures);
    expect(
      procedures({ OUTREACH_SEQUENCES: 'off' }).filter((path) => path.startsWith('sequences.')),
    ).toEqual([]);
    expect(procedures({ OUTREACH_SEQUENCES: 'on' })).toContain('sequences.list');
    // Everything else is the same either way.
    expect(procedures({ OUTREACH_SEQUENCES: 'off' })).toEqual(
      procedures({ OUTREACH_SEQUENCES: 'on' }).filter((path) => !path.startsWith('sequences.')),
    );
  });

  it('answers sequence routes and the link route with not found', async () => {
    const app = createTestApp(db);
    const ops = await insertAccount(db, 'ops');
    const browser = new TestBrowser(app);
    expect((await browser.signIn('ops', ops.email)).status).toBe(200);
    expect((await browser.query('ops', 'sequences.list')).status).toBe(404);
    expect((await browser.mutate('ops', 'sequences.runDue')).status).toBe(404);
    expect((await browser.query('ops', 'outreach.features')).data).toEqual({ sequences: false });
    const open = await app.app.inject({
      method: 'GET',
      url: `/api/outreach/open/${'a'.repeat(43)}`,
    });
    expect(open.statusCode).toBe(404);

    const onApp = createTestApp(db, { env: { OUTREACH_SEQUENCES: 'on' } });
    const opened = await onApp.app.inject({
      method: 'GET',
      url: `/api/outreach/open/${'a'.repeat(43)}`,
    });
    expect(opened.statusCode).toBe(302);
  });

  it('schedules no worker hook and seeds nothing', () => {
    const names = (deps: ReturnType<typeof off>) => bindRecoveryHooks(deps).map(({ name }) => name);
    expect(names(off())).not.toContain('outreach.sequence_schedule');
    expect(names(on())).toContain('outreach.sequence_schedule');
    const seed = (env?: ReturnType<typeof off>['env']) =>
      bindDemoHooks(db, async () => [], env).find(({ name }) => name === 'outreach.demo_sequences');
    expect(seed(off().env)?.afterCoreSeed).toBeUndefined();
    expect(seed()?.afterCoreSeed).toBeUndefined();
    expect(seed(on().env)?.afterCoreSeed).toBeTypeOf('function');
  });

  it('never reads or writes the sequence tables while the existing outreach flow runs', async () => {
    const deps = off();
    // Creating and migrating the test database counts too; measure from here.
    const before = await sequenceTableActivity();
    // The outreach module's own seed hooks (prospects, and sequences when on).
    for (const hook of bindDemoHooks(db, async () => [], deps.env)) {
      if (hook.name.startsWith('outreach.')) await hook.afterCoreSeed?.({ db });
    }
    const ops = await insertAccount(db, 'ops');
    const [record] = await db
      .select({ personId: prospectSourceRecords.personId })
      .from(prospectSourceRecords)
      .where(eq(prospectSourceRecords.emailNorm, 'lena.ortiz@example.com'));
    const lena = await resolveRoot(db, record?.personId ?? '');
    const sent = await startOutreach(db, {
      actorUserId: ops.id,
      prospectIds: [lena!],
      templateKey: 'outreach.first_touch',
      campaign: 'Flag off',
    });
    expect(sent.results[0]?.outcome).toBe('queued');
    const [enrollment] = await db
      .select()
      .from(outreachEnrollments)
      .where(
        and(
          eq(outreachEnrollments.prospectId, lena!),
          eq(outreachEnrollments.campaign, 'Flag off'),
        ),
      );
    const email = new MemoryEmail();
    const ctx = { db, env: deps.env, ports: { email } as never, log: silentLogger };
    await deliverEmail({ enrollmentId: enrollment!.id }, ctx);
    const token = /sign-up\?invite=([A-Za-z0-9_-]{43})/.exec(email.sent[0]?.text ?? '')?.[1];

    // The three sequence jobs, if a stale message were delivered, do nothing.
    const jobCtx = {
      ...ctx,
      seams: {} as never,
      jobId: 'x',
      attempt: 1,
      applyOnce: (() => undefined) as never,
    };
    await handlers['outreach.sequence_tick']?.({ requestedAt: new Date().toISOString() }, jobCtx);
    await handlers['outreach.send_sequence_step']?.({ sendId: crypto.randomUUID() }, jobCtx);
    await handlers['outreach.send_template_test']?.({ versionId: crypto.randomUUID() }, jobCtx);

    // Sign up through the API with the invite, then unsubscribe someone with a made-up token.
    const browser = new TestBrowser(createTestApp(db));
    await browser.mutate('expert', 'auth.signUp', {
      email: 'flag.off@example.com',
      password: TEST_PASSWORD,
      fullName: 'Lena Ortiz',
      termsVersion: CURRENT_TERMS_VERSION,
      privacyVersion: CURRENT_PRIVACY_VERSION,
    });
    const claim = await browser.mutate<{ linked: boolean }>('expert', 'outreach.claimInvite', {
      token: token ?? null,
    });
    expect(claim.data).toEqual({ linked: true });
    await unsubscribe(db, 'b'.repeat(43));
    expect(
      (await browser.mutate(null, 'outreach.unsubscribe', { token: 'c'.repeat(43) })).status,
    ).toBe(200);

    expect(await sequenceTableActivity()).toEqual(before);

    // The control: the same measurement does see a read once the flag is on.
    const onBrowser = new TestBrowser(createTestApp(db, { env: { OUTREACH_SEQUENCES: 'on' } }));
    await onBrowser.signIn('ops', ops.email);
    expect((await onBrowser.query('ops', 'sequences.list')).status).toBe(200);
    expect((await sequenceTableActivity())['outreach_sequences']).toBeGreaterThan(
      before['outreach_sequences'] ?? 0,
    );
  });
});
