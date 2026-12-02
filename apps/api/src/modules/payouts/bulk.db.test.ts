import { randomUUID } from 'node:crypto';
import {
  expertInvoices,
  offers,
  outboxMessages,
  payouts,
  projectAssignments,
  type Db,
} from '@aptura/db';
import { and, eq, inArray } from 'drizzle-orm';
import pino from 'pino';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  makeApplication,
  makeJob,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import type { AppLogger } from '../../core/logger.js';
import { createTestApp, insertAccount, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import {
  bulkPayOne,
  bulkWorkRef,
  opsPayoutsPage,
  PAGE_SIZE,
  payAllReady,
  readyPreview,
} from './bulk.js';
import { completeWork, fakeSetupSubmit, startPayoutSetup } from './payouts.js';
import { setFakeSettleMs } from './provider.js';

const database = useTestDatabase();
let db: Db;
let target: TestApp;
let ops: { id: string };
const log = pino({ level: 'silent' }) as unknown as AppLogger;

/** Two made-up projects: A with 53 GBP-paid experts, B with 3 EUR-paid experts. */
let projectA: string;
let projectB: string;
const assignmentsA: string[] = [];
const assignmentsB: string[] = [];

async function staff(projectId: string, currency: string, rateMinor: number, ready: boolean) {
  const expert = await insertAccount(db, 'expert');
  const job = await makeJob(db, ops.id, projectId);
  const application = await makeApplication(db, expert.id, job.id);
  const [offer] = await db
    .insert(offers)
    .values({
      applicationId: application.id,
      projectId,
      status: 'accepted',
      rateMinor,
      currency,
      rateUnit: 'hour',
      sentAt: new Date(),
      respondedAt: new Date(),
      createdBy: ops.id,
    })
    .returning();
  const [assignment] = await db
    .insert(projectAssignments)
    .values({
      projectId,
      expertId: expert.id,
      applicationId: application.id,
      offerId: offer?.id,
      assignedBy: ops.id,
    })
    .returning();
  if (assignment === undefined) throw new Error('no assignment');
  if (ready) {
    const { url } = await startPayoutSetup(target.deps, expert.id, '/payments');
    const recipientRef = /\/fake\/payouts\/([^?]+)/.exec(url)?.[1] ?? '';
    await fakeSetupSubmit(target.deps, expert.id, {
      recipientRef,
      country: 'GB',
      currency,
      accountHolder: 'Made-up Holder',
      last2: '42',
    });
  }
  return assignment.id;
}

beforeAll(async () => {
  db = database.db;
  setFakeSettleMs(0);
  target = createTestApp(db, { log });
  ops = await insertAccount(db, 'ops');
  projectA = (await makeProject(db, ops.id)).id;
  projectB = (await makeProject(db, ops.id)).id;
  for (let index = 0; index < 53; index += 1) {
    // Every tenth expert has not set up payouts yet, so is not ready.
    assignmentsA.push(await staff(projectA, 'GBP', 9_000, index % 10 !== 0));
  }
  for (let index = 0; index < 3; index += 1) {
    assignmentsB.push(await staff(projectB, 'EUR', 5_000, true));
  }
}, 180_000);

async function runBulkJobs(): Promise<number> {
  const jobs = await db
    .select({ id: outboxMessages.id, payload: outboxMessages.payload })
    .from(outboxMessages)
    .where(eq(outboxMessages.jobName, 'payouts.bulk_pay'));
  for (const job of jobs) await bulkPayOne(job.payload as never, { ...target.deps, log });
  return jobs.length;
}

describe('ops payouts page at scale', () => {
  it('pages 50 at a time and filters by project, currency and status', async () => {
    const first = await opsPayoutsPage(db, { projectId: projectA }, 1);
    expect(first.total).toBe(53);
    expect(first.rows).toHaveLength(PAGE_SIZE);
    expect(first.pages).toBe(2);
    const second = await opsPayoutsPage(db, { projectId: projectA }, 2);
    expect(second.rows).toHaveLength(3);
    const seen = new Set([...first.rows, ...second.rows].map((row) => row.assignmentId));
    expect(seen.size).toBe(53);

    expect((await opsPayoutsPage(db, { currency: 'EUR' }, 1)).total).toBe(3);
    const ready = await opsPayoutsPage(db, { projectId: projectA, status: 'ready' }, 1);
    expect(ready.total).toBe(47);
    expect(ready.counts.needs_setup).toBe(6);
    expect(ready.options.currencies).toEqual(expect.arrayContaining(['EUR', 'GBP']));
  });

  it('previews "Pay all ready" with the count and totals per currency', async () => {
    const preview = await readyPreview(db, {}, 2);
    expect(preview.count).toBe(50);
    expect(preview.totals).toEqual(
      expect.arrayContaining([
        { currency: 'GBP', totalMinor: 47 * 2 * 9_000 },
        { currency: 'EUR', totalMinor: 3 * 2 * 5_000 },
      ]),
    );
  });

  it('queues bulk pay through the worker, and a double click pays each assignment once', async () => {
    const batchId = randomUUID();
    const input = { filter: { projectId: projectB }, quantity: 2, batchId };
    // Nothing is paid inside the request: it only queues jobs.
    const [first, second] = await Promise.all([
      payAllReady(target.deps, ops.id, input),
      payAllReady(target.deps, ops.id, input),
    ]);
    expect(first.queued).toBe(3);
    expect(second.queued).toBe(3);
    const before = await db
      .select({ id: expertInvoices.id })
      .from(expertInvoices)
      .where(inArray(expertInvoices.assignmentId, assignmentsB));
    expect(before).toHaveLength(0);
    expect(await runBulkJobs()).toBe(3);
    // A redelivered job and a third click change nothing.
    await payAllReady(target.deps, ops.id, input);
    await runBulkJobs();

    const invoices = await db
      .select({ assignmentId: expertInvoices.assignmentId, total: expertInvoices.totalMinor })
      .from(expertInvoices)
      .where(
        and(
          inArray(expertInvoices.assignmentId, assignmentsB),
          eq(expertInvoices.workRef, bulkWorkRef(batchId)),
        ),
      );
    expect(invoices).toHaveLength(3);
    expect(new Set(invoices.map(({ assignmentId }) => assignmentId)).size).toBe(3);
    expect(invoices.every(({ total }) => total === 10_000)).toBe(true);

    // They are in flight now, so the filter shows them there and totals count them.
    const page = await opsPayoutsPage(db, { projectId: projectB }, 1);
    expect(page.counts.in_flight).toBe(3);
    expect(page.counts.ready).toBe(0);
    expect(page.totals).toEqual([
      { currency: 'EUR', paidMinor: 0, inFlightMinor: 30_000, failedMinor: 0, payouts: 3 },
    ]);
  });

  it('"Pay all ready" queues ready assignments only, never one already paid or paying', async () => {
    const projectC = (await makeProject(db, ops.id)).id;
    const [paid, processing, failed, ready, paidLater] = [
      await staff(projectC, 'USD', 7_000, true),
      await staff(projectC, 'USD', 7_000, true),
      await staff(projectC, 'USD', 7_000, true),
      await staff(projectC, 'USD', 7_000, true),
      await staff(projectC, 'USD', 7_000, true),
    ] as [string, string, string, string, string];
    // Earlier payouts under ops' own work refs, then set to each state.
    const pay = async (assignmentId: string, status: 'paid' | 'processing' | 'failed') => {
      await completeWork(target.deps, ops.id, {
        assignmentId,
        workRef: 'deliverable_1',
        quantity: 1,
        description: 'Made-up deliverable',
      });
      const [invoice] = await db
        .select({ id: expertInvoices.id })
        .from(expertInvoices)
        .where(eq(expertInvoices.assignmentId, assignmentId));
      await db
        .update(payouts)
        .set({
          status,
          paidAt: status === 'paid' ? new Date() : null,
          providerPaymentRef: status === 'failed' ? null : `pay_${randomUUID()}`,
          failureCode: status === 'failed' ? 'provider_rejected' : null,
        })
        .where(eq(payouts.invoiceId, invoice!.id));
    };
    await pay(paid, 'paid');
    await pay(processing, 'processing');
    await pay(failed, 'failed');

    const page = await opsPayoutsPage(db, { projectId: projectC }, 1);
    const stateOf = new Map(page.rows.map((row) => [row.assignmentId, row.payState]));
    expect(stateOf.get(paid)).toBe('paid');
    expect(stateOf.get(processing)).toBe('in_flight');
    expect(stateOf.get(failed)).toBe('failed');
    expect(stateOf.get(ready)).toBe('ready');
    expect((await readyPreview(db, { projectId: projectC }, 1)).count).toBe(2);

    const batchId = randomUUID();
    const result = await payAllReady(target.deps, ops.id, {
      filter: { projectId: projectC },
      quantity: 1,
      batchId,
    });
    expect(result.queued).toBe(2);
    const queued = await db
      .select({ payload: outboxMessages.payload })
      .from(outboxMessages)
      .where(eq(outboxMessages.jobName, 'payouts.bulk_pay'));
    const queuedIds = queued
      .map(({ payload }) => payload as { assignmentId: string; batchId: string })
      .filter((payload) => payload.batchId === batchId)
      .map(({ assignmentId }) => assignmentId);
    expect(queuedIds.sort()).toEqual([ready, paidLater].sort());

    // paidLater is paid by hand after the click: its queued job must not pay it again.
    await pay(paidLater, 'paid');
    for (const { payload } of queued) {
      if ((payload as { batchId: string }).batchId === batchId) {
        await bulkPayOne(payload as never, { ...target.deps, log });
      }
    }
    const bulkInvoices = await db
      .select({ assignmentId: expertInvoices.assignmentId })
      .from(expertInvoices)
      .where(eq(expertInvoices.workRef, bulkWorkRef(batchId)));
    expect(bulkInvoices.map(({ assignmentId }) => assignmentId)).toEqual([ready]);
  });
});
