import { createHash } from 'node:crypto';
import type { Env } from '@aptura/config';
import { expertInvoices, payouts, type Db, type RateUnit } from '@aptura/db';
import { priceInvoice } from '@aptura/domain';
import { inArray, sql, type SQL } from 'drizzle-orm';
import { AppError } from '../../core/errors/app-error.js';
import type { JobContext } from '../../core/jobs/handler.js';
import { enqueueInTx } from '../../core/jobs/outbox.js';
import { retryableTransaction } from '../../core/transaction.js';
import { completeWork } from './payouts.js';

/*
 * The ops Payouts page at scale: one page of assignments at a time, filters,
 * totals per currency, and "Pay approved work" for the current filter. Bulk pay
 * is queued as one worker job per approved work item (never paid inside the
 * request), and each one bills the item's own work ref, so a double click, a
 * retried request, a redelivered job or a second batch pays each item once.
 */

export const PAY_STATES = [
  'ready',
  'needs_setup',
  'in_flight',
  'paid',
  'failed',
  'no_terms',
  'closed',
] as const;
export type PayState = (typeof PAY_STATES)[number];

export const PAGE_SIZE = 50;
/** Assignments enqueued per transaction by "Pay all ready". */
export const BULK_CHUNK = 100;
/** The most one bulk pay click can queue (C20). Pay again for the rest. */
export const BULK_MAX = 200;

export interface PayoutFilter {
  status?: PayState | undefined;
  projectId?: string | undefined;
  country?: string | undefined;
  currency?: string | undefined;
  /** Assigned on or after (YYYY-MM-DD). */
  from?: string | undefined;
  /** Assigned on or before (YYYY-MM-DD). */
  to?: string | undefined;
}

/** Every assignment with its agreed pay, readiness, last payout and pay state. */
const STAGED = sql`
  staged AS (
    SELECT b.*,
      CASE
        WHEN b.rate_minor IS NULL THEN 'no_terms'
        WHEN b.assignment_status = 'removed' THEN 'closed'
        WHEN b.open_payouts > 0 THEN 'in_flight'
        WHEN b.paid_payouts > 0 THEN 'paid'
        WHEN b.last_status IN ('returned', 'failed') THEN 'failed'
        WHEN b.payout_readiness <> 'ready' THEN 'needs_setup'
        ELSE 'ready'
      END AS pay_state
    FROM (
      SELECT pa.id AS assignment_id,
        pa.status AS assignment_status,
        pa.expert_id,
        u.full_name AS expert_name,
        p.id AS project_id,
        p.name AS project_name,
        coalesce(t.rate_minor, o.rate_minor) AS rate_minor,
        coalesce(t.currency, o.currency) AS currency,
        coalesce(t.rate_unit, o.rate_unit) AS rate_unit,
        coalesce(pp.status, 'not_started') AS payout_readiness,
        ep.country_code AS country,
        pa.assigned_at,
        last.status AS last_status,
        -- Any invoice counts, not only the latest: an assignment with a payout on the way or
        -- already paid is never "ready", so "Pay all ready" cannot pay it a second time.
        (SELECT count(*) FROM expert_invoices ei JOIN payouts po ON po.invoice_id = ei.id
          WHERE ei.assignment_id = pa.id AND po.status IN ('queued', 'processing'))::int AS open_payouts,
        (SELECT count(*) FROM expert_invoices ei JOIN payouts po ON po.invoice_id = ei.id
          WHERE ei.assignment_id = pa.id AND po.status = 'paid')::int AS paid_payouts
      FROM project_assignments pa
      JOIN projects p ON p.id = pa.project_id
      JOIN users u ON u.id = pa.expert_id
      JOIN expert_profiles ep ON ep.user_id = pa.expert_id
      LEFT JOIN project_assignment_terms t ON t.assignment_id = pa.id
      LEFT JOIN offers o ON o.id = pa.offer_id
      LEFT JOIN payout_profiles pp ON pp.expert_user_id = pa.expert_id
      LEFT JOIN LATERAL (
        SELECT po.status FROM expert_invoices ei
        JOIN payouts po ON po.invoice_id = ei.id
        WHERE ei.assignment_id = pa.id
        ORDER BY ei.issued_at DESC, ei.seq DESC
        LIMIT 1
      ) last ON true
    ) b
  )`;

function where(filter: PayoutFilter, options: { status: boolean }): SQL {
  const parts: SQL[] = [sql`true`];
  if (options.status && filter.status) parts.push(sql`s.pay_state = ${filter.status}`);
  if (filter.projectId) parts.push(sql`s.project_id = ${filter.projectId}`);
  if (filter.country) parts.push(sql`s.country = ${filter.country}`);
  if (filter.currency) parts.push(sql`s.currency = ${filter.currency}`);
  if (filter.from) parts.push(sql`s.assigned_at >= ${filter.from}::date`);
  if (filter.to) parts.push(sql`s.assigned_at < ${filter.to}::date + 1`);
  return sql.join(parts, sql` AND `);
}

interface StagedRow extends Record<string, unknown> {
  assignment_id: string;
  assignment_status: 'active' | 'completed' | 'removed';
  expert_id: string;
  expert_name: string;
  project_id: string;
  project_name: string;
  rate_minor: number | null;
  currency: string | null;
  rate_unit: RateUnit | null;
  payout_readiness: 'not_started' | 'pending' | 'ready' | 'needs_attention';
  country: string | null;
  pay_state: PayState;
}

/** Ops: one page of assignments for the filter, with counts, totals and filter options. */
export async function opsPayoutsPage(db: Db, filter: PayoutFilter, page: number) {
  const offset = (page - 1) * PAGE_SIZE;
  const rows = await db.execute<StagedRow & { total: number }>(sql`
    WITH ${STAGED}
    SELECT s.*, count(*) OVER ()::int AS total FROM staged s
    WHERE ${where(filter, { status: true })}
    ORDER BY s.assigned_at DESC, s.assignment_id
    LIMIT ${PAGE_SIZE} OFFSET ${offset}
  `);
  const ids = rows.map((row) => row.assignment_id);
  const invoices =
    ids.length === 0
      ? []
      : await db
          .select({
            assignmentId: expertInvoices.assignmentId,
            invoiceId: expertInvoices.id,
            number: expertInvoices.number,
            totalMinor: expertInvoices.totalMinor,
            currency: expertInvoices.currency,
            issuedAt: expertInvoices.issuedAt,
            workRef: expertInvoices.workRef,
            payoutId: payouts.id,
            payoutStatus: payouts.status,
            attempt: payouts.attempt,
            failureCode: payouts.failureCode,
          })
          .from(expertInvoices)
          .innerJoin(payouts, sql`${payouts.invoiceId} = ${expertInvoices.id}`)
          .where(inArray(expertInvoices.assignmentId, ids))
          .orderBy(sql`${expertInvoices.issuedAt} ASC`);

  const counts = await db.execute<{ pay_state: PayState; n: number }>(sql`
    WITH ${STAGED}
    SELECT s.pay_state, count(*)::int AS n FROM staged s
    WHERE ${where(filter, { status: false })}
    GROUP BY s.pay_state
  `);
  const totals = await db.execute<{
    currency: string;
    paid_minor: number;
    in_flight_minor: number;
    failed_minor: number;
    payouts: number;
  }>(sql`
    WITH ${STAGED}
    SELECT po.currency,
      coalesce(sum(po.amount_minor) FILTER (WHERE po.status = 'paid'), 0)::bigint::float8 AS paid_minor,
      coalesce(sum(po.amount_minor) FILTER (WHERE po.status IN ('queued', 'processing')), 0)::bigint::float8 AS in_flight_minor,
      coalesce(sum(po.amount_minor) FILTER (WHERE po.status IN ('returned', 'failed')), 0)::bigint::float8 AS failed_minor,
      count(*)::int AS payouts
    FROM staged s
    JOIN expert_invoices ei ON ei.assignment_id = s.assignment_id
    JOIN payouts po ON po.invoice_id = ei.id
    WHERE ${where(filter, { status: true })}
    GROUP BY po.currency
    ORDER BY po.currency
  `);
  const options = await db.execute<{ kind: string; value: string; label: string }>(sql`
    WITH ${STAGED}
    SELECT DISTINCT 'project' AS kind, project_id::text AS value, project_name AS label FROM staged
    UNION SELECT DISTINCT 'country', country, country FROM staged WHERE country IS NOT NULL
    UNION SELECT DISTINCT 'currency', currency, currency FROM staged WHERE currency IS NOT NULL
    ORDER BY 1, 3
  `);

  const byState = Object.fromEntries(PAY_STATES.map((state) => [state, 0])) as Record<
    PayState,
    number
  >;
  for (const { pay_state, n } of counts) byState[pay_state] = n;
  const total = rows[0]?.total ?? 0;
  return {
    page,
    pageSize: PAGE_SIZE,
    total,
    pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    counts: byState,
    totals: totals.map((row) => ({
      currency: row.currency,
      paidMinor: Number(row.paid_minor),
      inFlightMinor: Number(row.in_flight_minor),
      failedMinor: Number(row.failed_minor),
      payouts: row.payouts,
    })),
    options: {
      projects: options
        .filter(({ kind }) => kind === 'project')
        .map(({ value, label }) => ({ id: value, name: label })),
      countries: options.filter(({ kind }) => kind === 'country').map(({ value }) => value),
      currencies: options.filter(({ kind }) => kind === 'currency').map(({ value }) => value),
    },
    rows: rows.map((row) => ({
      assignmentId: row.assignment_id,
      assignmentStatus: row.assignment_status,
      expertId: row.expert_id,
      expertName: row.expert_name,
      projectName: row.project_name,
      country: row.country,
      rateMinor: row.rate_minor,
      currency: row.currency,
      rateUnit: row.rate_unit,
      payoutReadiness: row.payout_readiness,
      payState: row.pay_state,
      payouts: invoices.filter(({ assignmentId }) => assignmentId === row.assignment_id),
    })),
  };
}

/*
 * Bulk pay bills approved work items, never assignments (C18, C19, CM-9). A work item is
 * one submitted task (`assignment_work_samples`) that ops has reviewed. Each item bills
 * under its own work ref, `item_<id>`, and `expert_invoices_work_unique` (assignment,
 * work ref) makes a second invoice for the same item impossible, from any batch or
 * click. An assignment paid before can be paid again for new approved items.
 */

/** Payouts above this, in major units of their currency, need a second approver (UI flag). */
export const SECOND_APPROVER_MAJOR = 1_000;

/** Fixed-fee assignments are paid once, by hand; hours and days need a quantity per item. */
const ITEM_UNITS: readonly RateUnit[] = ['hour', 'day', 'task', 'case'];

interface ItemRow extends StagedRow {
  item_id: string;
  task_ref: string;
  submitted_at: Date | string;
  last_paid_at: Date | string | null;
  total_items: number;
}

/** The work ref one work item bills under. The same item always gets the same ref. */
export function itemWorkRef(itemId: string): string {
  return `item_${itemId.replaceAll('-', '').toLowerCase()}`;
}

async function approvedItems(db: Db, filter: PayoutFilter) {
  return db.execute<ItemRow>(sql`
    WITH ${STAGED}
    SELECT s.*, w.id AS item_id, w.task_ref, w.submitted_at,
      (SELECT max(po.paid_at) FROM expert_invoices ei JOIN payouts po ON po.invoice_id = ei.id
        WHERE ei.assignment_id = s.assignment_id AND po.status = 'paid') AS last_paid_at,
      count(*) OVER ()::int AS total_items
    FROM staged s
    JOIN assignment_work_samples w ON w.assignment_id = s.assignment_id
    WHERE ${where(filter, { status: false })}
      AND s.rate_minor IS NOT NULL
      AND s.rate_unit IN (${sql.join(
        ITEM_UNITS.map((unit) => sql`${unit}`),
        sql`, `,
      )})
      AND s.assignment_status <> 'removed'
      AND s.payout_readiness = 'ready'
      AND w.submitted_at IS NOT NULL
      AND NOT w.abandoned
      AND w.reviewed_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM expert_invoices ei
        WHERE ei.assignment_id = s.assignment_id
          AND ei.work_ref = 'item_' || replace(w.id::text, '-', '')
      )
    ORDER BY w.submitted_at, w.id
    LIMIT ${BULK_MAX}
  `);
}

/** Units billed for one item: one task or case, or the hours or days ops typed per item. */
function unitsFor(row: StagedRow, quantity: number): number {
  return row.rate_unit === 'task' || row.rate_unit === 'case' ? 1 : quantity;
}

function amountFor(row: StagedRow, quantity: number): number {
  if (row.rate_minor === null || row.rate_unit === null) return 0;
  return priceInvoice([
    {
      description: 'preview',
      quantity: unitsFor(row, quantity),
      unit: row.rate_unit,
      unitAmountMinor: row.rate_minor,
    },
  ]).totalMinor;
}

function minorDigits(currency: string): number {
  return (
    new Intl.NumberFormat('en-GB', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}

/** True above £1,000 (or 1,000 of the payout's currency): show "needs second approver". */
export function needsSecondApprover(amountMinor: number, currency: string): boolean {
  return amountMinor > SECOND_APPROVER_MAJOR * 10 ** minorDigits(currency);
}

const iso = (value: Date | string | null) =>
  value === null ? null : new Date(value).toISOString();

export interface PreviewItem {
  itemId: string;
  assignmentId: string;
  expertName: string;
  projectName: string;
  taskRef: string;
  submittedAt: string | null;
  quantity: number;
  rateUnit: RateUnit;
  amountMinor: number;
  currency: string;
  lastPaidAt: string | null;
  needsSecondApprover: boolean;
}

/**
 * The binding fingerprint of a batch (C49): sha256 over each item's ID, units, amount
 * and currency, sorted. The client sends back the hash it was shown; pay refuses any
 * other.
 */
export function previewHash(
  items: readonly Pick<PreviewItem, 'itemId' | 'quantity' | 'amountMinor' | 'currency'>[],
): string {
  const lines = items
    .map((item) => `${item.itemId}:${item.quantity}:${item.amountMinor}:${item.currency}`)
    .sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

async function buildPreview(db: Db, filter: PayoutFilter, quantity: number) {
  const rows = await approvedItems(db, filter);
  const items: PreviewItem[] = rows.map((row) => {
    const amountMinor = amountFor(row, quantity);
    const currency = row.currency ?? '';
    return {
      itemId: row.item_id,
      assignmentId: row.assignment_id,
      expertName: row.expert_name,
      projectName: row.project_name,
      taskRef: row.task_ref,
      submittedAt: iso(row.submitted_at),
      quantity: unitsFor(row, quantity),
      rateUnit: row.rate_unit as RateUnit,
      amountMinor,
      currency,
      lastPaidAt: iso(row.last_paid_at),
      needsSecondApprover: needsSecondApprover(amountMinor, currency),
    };
  });
  const totals = new Map<string, number>();
  for (const item of items) {
    totals.set(item.currency, (totals.get(item.currency) ?? 0) + item.amountMinor);
  }
  return {
    count: items.length,
    /** Approved, unbilled items beyond this batch's cap: pay again to reach them. */
    remaining: Math.max(0, (rows[0]?.total_items ?? 0) - items.length),
    max: BULK_MAX,
    totals: [...totals]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, totalMinor]) => ({ currency, totalMinor })),
    items,
    previewHash: previewHash(items),
  };
}

/** What "Pay approved work" would pay for this filter: every item, totals per currency, hash. */
export async function readyPreview(db: Db, filter: PayoutFilter, quantity: number) {
  return buildPreview(db, filter, quantity);
}

/** The work ref a bulk batch billed before items (kept for invoices already issued). */
export function bulkWorkRef(batchId: string): string {
  return `bulk_${batchId.replaceAll('-', '').toLowerCase()}`;
}

/**
 * Queues one `payouts.bulk_pay` job per approved item, in chunks of BULK_CHUNK per
 * transaction, only if the batch still matches the preview ops confirmed. Safe to
 * repeat with the same batch ID; an item never bills twice whatever the batch.
 */
export async function payAllReady(
  deps: { db: Db; env: Env },
  opsId: string,
  input: { filter: PayoutFilter; quantity: number; batchId: string; previewHash: string },
) {
  const preview = await buildPreview(deps.db, input.filter, input.quantity);
  if (preview.previewHash !== input.previewHash) {
    throw new AppError({
      code: 'CONFLICT',
      reason: 'preview_changed',
      message:
        'What would be paid has changed since your preview. Nothing was paid. Check the new preview and confirm again.',
    });
  }
  for (let start = 0; start < preview.items.length; start += BULK_CHUNK) {
    const chunk = preview.items.slice(start, start + BULK_CHUNK);
    await retryableTransaction(deps.db, async (tx) => {
      for (const item of chunk) {
        await enqueueInTx(
          tx,
          'payouts.bulk_pay',
          {
            assignmentId: item.assignmentId,
            workItemId: item.itemId,
            opsId,
            batchId: input.batchId,
            quantity: item.quantity,
          },
          { dedupeKey: `payouts.bulk:${input.batchId}:${item.itemId}` },
        );
      }
    });
  }
  return { queued: preview.items.length };
}

/** Worker: bills and pays one approved work item. Repeat-safe via the item's work ref. */
export async function bulkPayOne(
  payload: {
    assignmentId: string;
    workItemId: string;
    opsId: string;
    batchId: string;
    quantity: number;
  },
  ctx: Pick<JobContext, 'db' | 'env' | 'log'>,
): Promise<void> {
  // Read again when the job runs: the item must still be approved work on this assignment.
  const [item] = await ctx.db.execute<{
    task_ref: string;
    project_name: string;
    submitted_at: Date | string;
  }>(sql`
    SELECT w.task_ref, p.name AS project_name, w.submitted_at
    FROM assignment_work_samples w
    JOIN project_assignments pa ON pa.id = w.assignment_id
    JOIN projects p ON p.id = pa.project_id
    WHERE w.id = ${payload.workItemId}
      AND w.assignment_id = ${payload.assignmentId}
      AND w.submitted_at IS NOT NULL
      AND NOT w.abandoned
      AND w.reviewed_at IS NOT NULL
  `);
  if (item === undefined) {
    ctx.log.warn({ assignmentId: payload.assignmentId }, 'bulk payout skipped: item not approved');
    return;
  }
  const period = new Date(item.submitted_at).toISOString().slice(0, 7);
  try {
    await completeWork(ctx, payload.opsId, {
      assignmentId: payload.assignmentId,
      workRef: itemWorkRef(payload.workItemId),
      quantity: payload.quantity,
      // "{project} – {task}, {period}" (C19): made-up names only, like every seed.
      description: `${item.project_name} – ${item.task_ref}, ${period}`.slice(0, 200),
    });
  } catch (error) {
    // No terms or a removed assignment: nothing to pay, and retrying won't change that.
    if (error instanceof AppError && error.code !== 'INTERNAL_SERVER_ERROR') {
      ctx.log.warn({ assignmentId: payload.assignmentId }, 'bulk payout skipped');
      return;
    }
    throw error;
  }
}
