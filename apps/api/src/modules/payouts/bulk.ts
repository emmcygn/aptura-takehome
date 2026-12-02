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
 * totals per currency, and "Pay all ready" for the current filter. Bulk pay is
 * queued as one worker job per assignment (never paid inside the request), and
 * each one bills the work ref `bulk_<batch>`, so a double click, a retried
 * request or a redelivered job pays each assignment once.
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
/** The most one "Pay all ready" click can queue. */
export const BULK_MAX = 5_000;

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

async function readyRows(db: Db, filter: PayoutFilter) {
  return db.execute<StagedRow>(sql`
    WITH ${STAGED}
    SELECT s.* FROM staged s
    WHERE ${where({ ...filter, status: 'ready' }, { status: true })}
    ORDER BY s.assigned_at DESC, s.assignment_id
    LIMIT ${BULK_MAX + 1}
  `);
}

function amountFor(row: StagedRow, quantity: number): number {
  if (row.rate_minor === null || row.rate_unit === null) return 0;
  return priceInvoice([
    {
      description: 'preview',
      quantity: row.rate_unit === 'fixed' ? 1 : quantity,
      unit: row.rate_unit,
      unitAmountMinor: row.rate_minor,
    },
  ]).totalMinor;
}

/** What "Pay all ready" would queue for this filter: the count and totals per currency. */
export async function readyPreview(db: Db, filter: PayoutFilter, quantity: number) {
  const rows = await readyRows(db, filter);
  if (rows.length > BULK_MAX) throw tooMany();
  const totals = new Map<string, number>();
  for (const row of rows) {
    if (row.currency === null) continue;
    totals.set(row.currency, (totals.get(row.currency) ?? 0) + amountFor(row, quantity));
  }
  return {
    count: rows.length,
    totals: [...totals].map(([currency, totalMinor]) => ({ currency, totalMinor })),
  };
}

const tooMany = () =>
  new AppError({
    code: 'BAD_REQUEST',
    reason: 'too_many',
    message: `Narrow the filter: one click pays at most ${BULK_MAX} assignments.`,
  });

/** The work ref a bulk batch bills, the same for every retry of that batch. */
export function bulkWorkRef(batchId: string): string {
  return `bulk_${batchId.replaceAll('-', '').toLowerCase()}`;
}

/**
 * Queues one `payouts.bulk_pay` job per ready assignment, in chunks of
 * BULK_CHUNK per transaction. Safe to repeat with the same batch ID.
 */
export async function payAllReady(
  deps: { db: Db; env: Env },
  opsId: string,
  input: { filter: PayoutFilter; quantity: number; batchId: string },
) {
  const rows = await readyRows(deps.db, input.filter);
  if (rows.length > BULK_MAX) throw tooMany();
  for (let start = 0; start < rows.length; start += BULK_CHUNK) {
    const chunk = rows.slice(start, start + BULK_CHUNK);
    await retryableTransaction(deps.db, async (tx) => {
      for (const row of chunk) {
        await enqueueInTx(
          tx,
          'payouts.bulk_pay',
          {
            assignmentId: row.assignment_id,
            opsId,
            batchId: input.batchId,
            quantity: input.quantity,
          },
          { dedupeKey: `payouts.bulk:${input.batchId}:${row.assignment_id}` },
        );
      }
    });
  }
  return { queued: rows.length };
}

/** Worker: bills and pays one assignment of a bulk batch. Repeat-safe via the work ref. */
export async function bulkPayOne(
  payload: { assignmentId: string; opsId: string; batchId: string; quantity: number },
  ctx: Pick<JobContext, 'db' | 'env' | 'log'>,
): Promise<void> {
  // Checked again when the job runs: the assignment may have been paid, or had a payout
  // started, under another work ref since the click. This batch's own invoice is allowed
  // through, so a redelivered job still finishes its own payout.
  const [other] = await ctx.db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM expert_invoices ei JOIN payouts po ON po.invoice_id = ei.id
    WHERE ei.assignment_id = ${payload.assignmentId}
      AND ei.work_ref <> ${bulkWorkRef(payload.batchId)}
      AND po.status IN ('queued', 'processing', 'paid')
  `);
  if ((other?.n ?? 0) > 0) {
    ctx.log.warn(
      { assignmentId: payload.assignmentId },
      'bulk payout skipped: already paid or paying',
    );
    return;
  }
  try {
    await completeWork(ctx, payload.opsId, {
      assignmentId: payload.assignmentId,
      workRef: bulkWorkRef(payload.batchId),
      quantity: payload.quantity,
      description: 'Work completed (bulk payout)',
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
