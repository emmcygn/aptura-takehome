import { Writable } from 'node:stream';
import {
  events,
  expertInvoices,
  fakePayoutRecords,
  offers,
  outboxMessages,
  payoutProfiles,
  payouts,
  projectAssignments,
  type Db,
} from '@aptura/db';
import { MemoryEmail } from '@aptura/ports';
import { and, eq, like, or, sql } from 'drizzle-orm';
import pino from 'pino';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  makeApplication,
  makeJob,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { applyOnce } from '../../core/jobs/apply-once.js';
import type { AppLogger } from '../../core/logger.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { buildJobHandlers } from '../../job-handlers.js';
import {
  checkPayout,
  completeWork,
  fakeSetupSubmit,
  retryPayout,
  sendPayout,
  startPayoutSetup,
} from './payouts.js';
import { setFakeSettleMs } from './provider.js';

const database = useTestDatabase();
let db: Db;
let target: TestApp;
let ops: { id: string; email: string };
const logLines: string[] = [];
const email = new MemoryEmail();

const HOLDER = 'Quillon Marsh-Vantablack';

beforeAll(async () => {
  db = database.db;
  setFakeSettleMs(0);
  const log = pino(
    { level: 'debug' },
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        logLines.push(chunk.toString());
        done();
      },
    }),
  ) as unknown as AppLogger;
  target = createTestApp(db, { log, ports: { email } });
  ops = await insertAccount(db, 'ops');
});

/** An expert with an active assignment paid £90 per hour (offer terms). */
async function staffedExpert() {
  const expert = await insertAccount(db, 'expert');
  const project = await makeProject(db, ops.id);
  const job = await makeJob(db, ops.id, project.id);
  const application = await makeApplication(db, expert.id, job.id);
  const [offer] = await db
    .insert(offers)
    .values({
      applicationId: application.id,
      projectId: project.id,
      status: 'accepted',
      rateMinor: 9_000,
      currency: 'GBP',
      rateUnit: 'hour',
      sentAt: new Date(),
      respondedAt: new Date(),
      createdBy: ops.id,
    })
    .returning();
  const [assignment] = await db
    .insert(projectAssignments)
    .values({
      projectId: project.id,
      expertId: expert.id,
      applicationId: application.id,
      offerId: offer?.id,
      assignedBy: ops.id,
    })
    .returning();
  if (assignment === undefined) throw new Error('no assignment');
  return { expert, assignmentId: assignment.id };
}

async function setUpPayouts(expertId: string, accountHolder = HOLDER, last2 = '42') {
  const { url } = await startPayoutSetup(target.deps, expertId, '/payments');
  const recipientRef = /\/fake\/payouts\/([^?]+)/.exec(url)?.[1];
  if (recipientRef === undefined) throw new Error('no hosted page');
  await fakeSetupSubmit(target.deps, expertId, {
    recipientRef,
    country: 'GB',
    currency: 'GBP',
    accountHolder,
    last2,
  });
  return recipientRef;
}

const handled = new Set<string>();
/** Runs every queued payouts job once, like the worker (delays ignored). */
async function drain(): Promise<number> {
  let ran = 0;
  for (let round = 0; round < 10; round += 1) {
    const queued = await db
      .select({
        id: outboxMessages.id,
        name: outboxMessages.jobName,
        payload: outboxMessages.payload,
      })
      .from(outboxMessages)
      .where(
        or(like(outboxMessages.jobName, 'payouts.%'), eq(outboxMessages.jobName, 'email.send')),
      );
    const fresh = queued.filter(({ id }) => !handled.has(id));
    if (fresh.length === 0) return ran;
    for (const job of fresh) {
      handled.add(job.id);
      await runJob(job.id, job.name, job.payload);
      ran += 1;
    }
  }
  return ran;
}

async function runJob(jobId: string, name: string, payload: unknown) {
  const ctx = {
    ...target.deps,
    applyOnce: (effect: string, change: Parameters<typeof applyOnce>[2]) =>
      applyOnce(db, { jobId, effect }, change),
  };
  if (name === 'payouts.send_payout') await sendPayout(payload as never, ctx);
  if (name === 'payouts.check_payout') await checkPayout(payload as never, ctx);
  // The paid email goes through the shared email layer (`email.send`).
  if (name === 'email.send') {
    const handlers = buildJobHandlers(target.deps) as Record<
      string,
      (
        payload: unknown,
        meta: { jobId: string; messageId: string; attempt: number },
      ) => Promise<void>
    >;
    await handlers['email.send']?.(payload, { jobId, messageId: jobId, attempt: 1 });
  }
}

const work = (assignmentId: string, workRef = 'deliverable_1') => ({
  assignmentId,
  workRef,
  quantity: 7.5,
  description: 'Made-up evidence review',
});

describe('marking work complete', () => {
  it('numbers invoices in order and prices them from the agreed terms', async () => {
    const { assignmentId } = await staffedExpert();
    const first = await completeWork(target.deps, ops.id, work(assignmentId, 'deliverable_1'));
    const second = await completeWork(target.deps, ops.id, work(assignmentId, 'deliverable_2'));
    const rows = await db
      .select({
        id: expertInvoices.id,
        number: expertInvoices.number,
        total: expertInvoices.totalMinor,
      })
      .from(expertInvoices)
      .where(eq(expertInvoices.assignmentId, assignmentId))
      .orderBy(expertInvoices.seq);
    const year = new Date().getUTCFullYear();
    expect(rows.map(({ number }) => number)).toEqual([
      expect.stringMatching(new RegExp(`^APT-SB-${year}-\\d{4}$`)),
      expect.stringMatching(new RegExp(`^APT-SB-${year}-\\d{4}$`)),
    ]);
    const [a, b] = rows.map(({ number }) => Number(number.slice(-4)));
    expect(b).toBe((a ?? 0) + 1);
    expect(rows.map(({ id }) => id)).toEqual([first.invoiceId, second.invoiceId]);
    expect(rows[0]?.total).toBe(67_500); // 7.5 h x £90
  });

  it('bills the same work once, even on a double click', async () => {
    const { assignmentId } = await staffedExpert();
    const results = await Promise.all([
      completeWork(target.deps, ops.id, work(assignmentId)),
      completeWork(target.deps, ops.id, work(assignmentId)),
    ]);
    const again = await completeWork(target.deps, ops.id, work(assignmentId));
    expect(results.filter(({ created }) => created)).toHaveLength(1);
    expect(new Set([...results, again].map(({ payoutId }) => payoutId)).size).toBe(1);
    const [count] = await db
      .select({
        invoices: sql<number>`count(DISTINCT ${expertInvoices.id})::int`,
        payouts: sql<number>`count(${payouts.id})::int`,
      })
      .from(expertInvoices)
      .leftJoin(payouts, eq(payouts.invoiceId, expertInvoices.id))
      .where(eq(expertInvoices.assignmentId, assignmentId));
    expect(count).toEqual({ invoices: 1, payouts: 1 });
  });
});

describe('paying out', () => {
  it('pays once, even when every job is delivered twice, and emails once', async () => {
    const { expert, assignmentId } = await staffedExpert();
    await setUpPayouts(expert.id);
    const { payoutId } = await completeWork(target.deps, ops.id, work(assignmentId));
    const before = email.sent.length;

    // Every delivery runs twice with the same job id, as a redelivering queue would.
    for (let round = 0; round < 6; round += 1) {
      const queued = await db
        .select({
          id: outboxMessages.id,
          name: outboxMessages.jobName,
          payload: outboxMessages.payload,
        })
        .from(outboxMessages)
        .where(
          or(like(outboxMessages.jobName, 'payouts.%'), eq(outboxMessages.jobName, 'email.send')),
        );
      for (const job of queued.filter(({ id }) => !handled.has(id))) {
        handled.add(job.id);
        await runJob(job.id, job.name, job.payload);
        await runJob(job.id, job.name, job.payload);
      }
    }

    const [payout] = await db.select().from(payouts).where(eq(payouts.id, payoutId));
    expect(payout).toMatchObject({ status: 'paid', attempt: 1, failureCode: null });
    const [invoice] = await db
      .select({ status: expertInvoices.status })
      .from(expertInvoices)
      .where(eq(expertInvoices.id, payout?.invoiceId ?? ''));
    expect(invoice?.status).toBe('paid');
    const payments = await db
      .select()
      .from(fakePayoutRecords)
      .where(
        and(eq(fakePayoutRecords.expertUserId, expert.id), eq(fakePayoutRecords.kind, 'payment')),
      );
    expect(payments).toHaveLength(1);
    const paidEvents = await db
      .select()
      .from(events)
      .where(and(eq(events.type, 'payout.paid'), eq(events.subjectId, payoutId)));
    expect(paidEvents).toHaveLength(1);
    const mails = email.sent.slice(before);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.subject).toBe("You've been paid £675");
    expect(mails[0]?.text).toMatch(/APT-SB-\d{4}-\d{4}/);
    expect(mails[0]?.text).toContain('/payments/');
  });

  it('fails cleanly when the expert never added details, and a retry pays later', async () => {
    const { expert, assignmentId } = await staffedExpert();
    const { payoutId } = await completeWork(target.deps, ops.id, work(assignmentId));
    await drain();
    expect((await db.select().from(payouts).where(eq(payouts.id, payoutId)))[0]).toMatchObject({
      status: 'failed',
      failureCode: 'recipient_incomplete',
    });
    await setUpPayouts(expert.id);
    expect((await retryPayout(target.deps, ops.id, payoutId)).retried).toBe(true);
    await drain();
    expect((await db.select().from(payouts).where(eq(payouts.id, payoutId)))[0]).toMatchObject({
      status: 'paid',
      attempt: 2,
    });
  });

  it('shows a returned payout on both sides, and a retry run twice pays exactly once', async () => {
    const { expert, assignmentId } = await staffedExpert();
    const recipientRef = await setUpPayouts(expert.id, 'Return Test');
    const { payoutId } = await completeWork(target.deps, ops.id, work(assignmentId));
    await drain();
    expect((await db.select().from(payouts).where(eq(payouts.id, payoutId)))[0]).toMatchObject({
      status: 'returned',
      failureCode: 'account_returned',
      attempt: 1,
    });
    const [profile] = await db
      .select()
      .from(payoutProfiles)
      .where(eq(payoutProfiles.expertUserId, expert.id));
    expect(profile).toMatchObject({ status: 'needs_attention', attentionCode: 'account_returned' });

    // The expert fixes their details on the hosted page.
    await fakeSetupSubmit(target.deps, expert.id, {
      recipientRef,
      country: 'GB',
      currency: 'GBP',
      accountHolder: HOLDER,
      last2: '07',
    });
    const [first, second] = await Promise.all([
      retryPayout(target.deps, ops.id, payoutId),
      retryPayout(target.deps, ops.id, payoutId),
    ]);
    expect([first.retried, second.retried].sort()).toEqual([false, true]);
    await drain();
    expect((await retryPayout(target.deps, ops.id, payoutId)).retried).toBe(false);

    expect((await db.select().from(payouts).where(eq(payouts.id, payoutId)))[0]).toMatchObject({
      status: 'paid',
      attempt: 2,
      failureCode: null,
    });
    const payments = await db
      .select({ value: fakePayoutRecords.value })
      .from(fakePayoutRecords)
      .where(
        and(eq(fakePayoutRecords.expertUserId, expert.id), eq(fakePayoutRecords.kind, 'payment')),
      );
    expect(payments.map(({ value }) => (value as { outcome: string }).outcome).sort()).toEqual([
      'paid',
      'returned',
    ]);
  });
});

describe('self-serve setup', () => {
  it('starts bank setup without an offer or assignment', async () => {
    const expert = await insertAccount(db, 'expert');
    const browser = new TestBrowser(target);
    await browser.signIn('expert', expert.email);

    const started = await browser.mutate<{ url: string }>('expert', 'payouts.startSetup', {
      returnPath: '/payments',
    });

    expect(started.status, started.raw).toBe(200);
    expect(started.data?.url).toContain('/fake/payouts/');
  });
});

describe('privacy', () => {
  it('keeps bank details out of logs, events and expert-facing routes', async () => {
    const { expert, assignmentId } = await staffedExpert();
    const browser = new TestBrowser(target);
    await browser.signIn('expert', expert.email);

    const started = await browser.mutate<{ url: string }>('expert', 'payouts.startSetup', {
      returnPath: '/payments',
    });
    const recipientRef = /\/fake\/payouts\/([^?]+)/.exec(started.data?.url ?? '')?.[1] ?? '';
    // A full account number is refused outright: only two digits ever arrive.
    const tooMuch = await browser.mutate('expert', 'payouts.fakeSetupSubmit', {
      recipientRef,
      country: 'GB',
      currency: 'GBP',
      accountHolder: HOLDER,
      last2: '12345678',
    });
    expect(tooMuch.status).toBe(400);
    const saved = await browser.mutate('expert', 'payouts.fakeSetupSubmit', {
      recipientRef,
      country: 'GB',
      currency: 'GBP',
      accountHolder: HOLDER,
      last2: '58',
    });
    expect(saved.status).toBe(200);
    await completeWork(target.deps, ops.id, work(assignmentId));
    await drain();

    const payments = await browser.query<{ items: { invoiceId: string }[] }>(
      'expert',
      'payouts.myPayments',
    );
    const invoice = await browser.query('expert', 'payouts.myInvoice', {
      invoiceId: payments.data?.items[0]?.invoiceId,
    });
    const responses = [
      started.raw,
      saved.raw,
      (await browser.query('expert', 'payouts.myStatus')).raw,
      payments.raw,
      invoice.raw,
      (await browser.query('expert', 'payouts.fakeSetupPage', { recipientRef })).raw,
    ].join('\n');
    expect(responses).toContain('"last2":"58"');
    expect(responses).not.toContain(HOLDER);
    expect(responses).not.toMatch(/fake-(pmt|inv)-/);
    expect(responses).not.toMatch(/"(accountNumber|iban|sortCode|routingNumber)"/i);

    // Another expert can't open this expert's hosted page or invoice.
    const other = await insertAccount(db, 'expert');
    const stranger = new TestBrowser(target);
    await stranger.signIn('expert', other.email);
    expect((await stranger.query('expert', 'payouts.fakeSetupPage', { recipientRef })).status).toBe(
      404,
    );
    expect(
      (
        await stranger.query('expert', 'payouts.myInvoice', {
          invoiceId: payments.data?.items[0]?.invoiceId,
        })
      ).status,
    ).toBe(404);

    const logs = logLines.join('');
    expect(logs).not.toContain(HOLDER);
    expect(logs).not.toContain('Return Test');
    expect(logs).not.toContain(expert.email);

    const payloads = await db
      .select({ payload: events.payload })
      .from(events)
      .where(
        sql`split_part(${events.type}, '.', 1) IN ('payout', 'payout_profile', 'expert_invoice')`,
      );
    expect(payloads.length).toBeGreaterThan(3);
    for (const { payload } of payloads) {
      expect(JSON.stringify(payload)).not.toMatch(/last2|Minor|GBP|Marsh|"\d{2}"/);
    }
    // The database never has more than two digits of an account.
    const digits = await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM payout_profiles WHERE length(account_last2) > 2`,
    );
    expect(digits[0]?.n ?? 0).toBe(0);
  });
});
