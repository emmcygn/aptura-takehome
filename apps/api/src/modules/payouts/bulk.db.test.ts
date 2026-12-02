import { randomUUID } from 'node:crypto';
import {
  assignmentWorkSamples,
  expertInvoices,
  offers,
  outboxMessages,
  payouts,
  projectAssignments,
  type Db,
} from '@aptura/db';
import { eq, inArray } from 'drizzle-orm';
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
import { AppError } from '../../core/errors/app-error.js';
import {
  BULK_MAX,
  bulkPayOne,
  itemWorkRef,
  needsSecondApprover,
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
  // One approved item each. Unreviewed and abandoned work is never billable.
  for (const assignmentId of [...assignmentsA, ...assignmentsB]) await work(assignmentId);
  await work(assignmentsB[0]!, 'unreviewed');
  await work(assignmentsB[1]!, 'abandoned');
}, 180_000);

let taskSeq = 0;
/** Adds work items to an assignment: approved (reviewed), unreviewed, or abandoned. */
async function work(
  assignmentId: string,
  kind: 'approved' | 'unreviewed' | 'abandoned' = 'approved',
  count = 1,
): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    taskSeq += 1;
    const handedOut = new Date(Date.now() - 3 * 86_400_000);
    const submitted = kind === 'abandoned' ? null : new Date(Date.now() - 86_400_000 + taskSeq);
    const [row] = await db
      .insert(assignmentWorkSamples)
      .values({
        assignmentId,
        taskRef: `made_up_task_${taskSeq}`,
        assignedAt: handedOut,
        submittedAt: submitted,
        abandoned: kind === 'abandoned',
        outputText: 'Made-up work.',
        ...(kind === 'approved'
          ? { reviewerScore: 4, reviewedBy: ops.id, reviewedAt: new Date() }
          : {}),
      })
      .returning({ id: assignmentWorkSamples.id });
    ids.push(row!.id);
  }
  return ids;
}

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

  it('previews every approved item with totals per currency and a binding hash', async () => {
    const preview = await readyPreview(db, {}, 2);
    // 47 ready GBP experts and 3 EUR experts; the six without payout setup wait.
    expect(preview.count).toBe(50);
    expect(preview.remaining).toBe(0);
    expect(preview.totals).toEqual([
      { currency: 'EUR', totalMinor: 3 * 2 * 5_000 },
      { currency: 'GBP', totalMinor: 47 * 2 * 9_000 },
    ]);
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/);
    const item = preview.items.find(({ assignmentId }) => assignmentId === assignmentsB[0]);
    expect(item).toMatchObject({
      quantity: 2,
      amountMinor: 10_000,
      currency: 'EUR',
      lastPaidAt: null,
    });
    expect(item?.needsSecondApprover).toBe(false);
    // The same filter and quantity give the same hash; a different quantity does not.
    expect((await readyPreview(db, {}, 2)).previewHash).toBe(preview.previewHash);
    expect((await readyPreview(db, {}, 3)).previewHash).not.toBe(preview.previewHash);
  });

  it('refuses to pay when the batch no longer matches the preview, and pays nothing', async () => {
    const preview = await readyPreview(db, { projectId: projectB }, 2);
    const batchId = randomUUID();
    const refused = payAllReady(target.deps, ops.id, {
      filter: { projectId: projectB },
      quantity: 3, // not what the preview showed
      batchId,
      previewHash: preview.previewHash,
    });
    await expect(refused).rejects.toBeInstanceOf(AppError);
    await expect(refused).rejects.toMatchObject({ reason: 'preview_changed' });
    const queued = await db
      .select({ payload: outboxMessages.payload })
      .from(outboxMessages)
      .where(eq(outboxMessages.jobName, 'payouts.bulk_pay'));
    expect(
      queued.filter(({ payload }) => (payload as { batchId: string }).batchId === batchId),
    ).toEqual([]);
  });

  it('queues through the worker, and a double click pays each item once', async () => {
    const { previewHash } = await readyPreview(db, { projectId: projectB }, 2);
    const batchId = randomUUID();
    const input = { filter: { projectId: projectB }, quantity: 2, batchId, previewHash };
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
    await runBulkJobs();
    // A redelivered job changes nothing, and the paid items drop out of the next preview.
    await runBulkJobs();
    const after = await readyPreview(db, { projectId: projectB }, 2);
    expect(after.count).toBe(0);
    await expect(payAllReady(target.deps, ops.id, input)).rejects.toMatchObject({
      reason: 'preview_changed',
    });

    const invoices = await db
      .select({
        assignmentId: expertInvoices.assignmentId,
        total: expertInvoices.totalMinor,
        workRef: expertInvoices.workRef,
        lines: expertInvoices.lineItems,
      })
      .from(expertInvoices)
      .where(inArray(expertInvoices.assignmentId, assignmentsB));
    expect(invoices).toHaveLength(3);
    expect(new Set(invoices.map(({ assignmentId }) => assignmentId)).size).toBe(3);
    expect(invoices.every(({ total }) => total === 10_000)).toBe(true);
    expect(invoices.every(({ workRef }) => workRef.startsWith('item_'))).toBe(true);
    // The line says which project and task, and when (C19).
    const [line] = invoices[0]!.lines as { description: string }[];
    expect(line?.description).toMatch(/ – made_up_task_\d+, \d{4}-\d{2}$/);

    const page = await opsPayoutsPage(db, { projectId: projectB }, 1);
    expect(page.counts.in_flight).toBe(3);
    expect(page.totals).toEqual([
      { currency: 'EUR', paidMinor: 0, inFlightMinor: 30_000, failedMinor: 0, payouts: 3 },
    ]);
  });

  it('pays an assignment paid before for new approved work, but never the same item twice', async () => {
    const projectC = (await makeProject(db, ops.id)).id;
    const [paidBefore, billedItem] = [
      await staff(projectC, 'USD', 7_000, true),
      await staff(projectC, 'USD', 7_000, true),
    ] as [string, string];
    // paidBefore: an earlier payout under ops' own work ref, now paid, plus a new item.
    await completeWork(target.deps, ops.id, {
      assignmentId: paidBefore,
      workRef: 'deliverable_1',
      quantity: 1,
      description: 'Made-up deliverable',
    });
    await db
      .update(payouts)
      .set({ status: 'paid', paidAt: new Date(), providerPaymentRef: `pay_${randomUUID()}` })
      .where(
        inArray(
          payouts.invoiceId,
          db
            .select({ id: expertInvoices.id })
            .from(expertInvoices)
            .where(eq(expertInvoices.assignmentId, paidBefore)),
        ),
      );
    const [newItem] = await work(paidBefore);
    // billedItem: its only item was already billed by hand.
    const [oldItem] = await work(billedItem);
    await completeWork(target.deps, ops.id, {
      assignmentId: billedItem,
      workRef: itemWorkRef(oldItem!),
      quantity: 1,
      description: 'Made-up task',
    });

    const preview = await readyPreview(db, { projectId: projectC }, 1);
    expect(preview.items.map(({ itemId }) => itemId)).toEqual([newItem]);
    expect(preview.items[0]?.lastPaidAt).not.toBeNull();

    // A second item on billedItem arrives, is previewed, and then is paid by hand before the job runs.
    const [lateItem] = await work(billedItem);
    const next = await readyPreview(db, { projectId: projectC }, 1);
    const batchId = randomUUID();
    await payAllReady(target.deps, ops.id, {
      filter: { projectId: projectC },
      quantity: 1,
      batchId,
      previewHash: next.previewHash,
    });
    await completeWork(target.deps, ops.id, {
      assignmentId: billedItem,
      workRef: itemWorkRef(lateItem!),
      quantity: 1,
      description: 'Made-up task',
    });
    await runBulkJobs();
    await runBulkJobs();

    for (const item of [newItem!, oldItem!, lateItem!]) {
      const billed = await db
        .select({ id: expertInvoices.id })
        .from(expertInvoices)
        .where(eq(expertInvoices.workRef, itemWorkRef(item)));
      expect(billed).toHaveLength(1);
    }
    expect((await readyPreview(db, { projectId: projectC }, 1)).count).toBe(0);
  });

  it(`caps one batch at ${BULK_MAX} items and flags payouts over 1,000 for a second approver`, async () => {
    const projectD = (await makeProject(db, ops.id)).id;
    const assignment = await staff(projectD, 'GBP', 9_000, true);
    await work(assignment, 'approved', BULK_MAX + 5);
    const preview = await readyPreview(db, { projectId: projectD }, 12);
    expect(preview.count).toBe(BULK_MAX);
    expect(preview.remaining).toBe(5);
    // 12 hours at £90 is £1,080.
    expect(preview.items[0]).toMatchObject({ amountMinor: 108_000, needsSecondApprover: true });
    expect(needsSecondApprover(100_000, 'GBP')).toBe(false);
    expect(needsSecondApprover(100_001, 'GBP')).toBe(true);
    expect(needsSecondApprover(100_001, 'JPY')).toBe(true);
    expect(needsSecondApprover(1_000, 'JPY')).toBe(false);
  }, 60_000);
});
