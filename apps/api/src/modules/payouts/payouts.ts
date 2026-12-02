import type { Env } from '@aptura/config';
import {
  applications,
  expertInvoiceCounters,
  expertInvoices,
  lockExpertsForPersonalData,
  offers,
  payoutProfiles,
  payouts,
  projectAssignments,
  projectAssignmentTerms,
  projects,
  users,
  type Db,
  type RateUnit,
  type Tx,
} from '@aptura/db';
import {
  canRetryPayout,
  invoiceNumber,
  payoutKeys,
  priceInvoice,
  type InvoiceLine,
} from '@aptura/domain';
import type { PayoutFailureCode, PayoutPayment } from '@aptura/ports';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { sendTemplatedEmail } from '../../core/email/send-templated-email.js';
import { AppError } from '../../core/errors/app-error.js';
import {
  clampLimit,
  keysetAfter,
  keysetKey,
  keysetOrder,
  toPage,
  type Keyset,
} from '../../core/paging.js';
import type { JobContext } from '../../core/jobs/handler.js';
import { enqueueInTx } from '../../core/jobs/outbox.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';
import { fakeProvider, payoutProvider } from './provider.js';

type Deps = { db: Db; env: Env };

/** Seconds between reads of a processing payment, and how many reads before we stop. */
const CHECK_EVERY_SECONDS = 5;
const MAX_CHECKS = 120;

const unavailable = () =>
  new AppError({ code: 'NOT_FOUND', reason: 'not_found', message: 'This is unavailable.' });

/* ------------------------------------------------------------------ */
/* Expert: "while you wait" setup                                       */
/* ------------------------------------------------------------------ */

export type WaitingOn =
  'assessment' | 'offer' | 'answer' | 'onboarding' | 'project' | 'approval' | null;

/**
 * What the expert is waiting on, if anything: picks the card's wording. Being
 * on a project wins, and an offer already sent is the expert's to answer
 * (swarm minor 3: staffed Keiko read "Reviews usually take a day", and Tara
 * read "Your offer is on its way" with the offer on screen).
 */
async function waitingOn(db: Db, expertId: string): Promise<WaitingOn> {
  const [active] = await db
    .select({ id: projectAssignments.id })
    .from(projectAssignments)
    .where(and(eq(projectAssignments.expertId, expertId), eq(projectAssignments.status, 'active')))
    .limit(1);
  if (active !== undefined) return 'approval';
  const rows = await db
    .select({ status: applications.status })
    .from(applications)
    .where(eq(applications.expertId, expertId));
  const statuses = new Set(rows.map(({ status }) => status));
  if (statuses.has('onboarding')) return 'onboarding';
  if (statuses.has('offered')) return 'answer';
  if (statuses.has('passed')) return 'offer';
  if (statuses.has('submitted') || statuses.has('in_assessment')) return 'assessment';
  if (statuses.has('ready')) return 'project';
  return null;
}

export async function myPayoutStatus(db: Db, expertId: string) {
  const [profile] = await db
    .select({
      status: payoutProfiles.status,
      country: payoutProfiles.country,
      currency: payoutProfiles.currency,
      last2: payoutProfiles.accountLast2,
      attentionCode: payoutProfiles.attentionCode,
    })
    .from(payoutProfiles)
    .where(eq(payoutProfiles.expertUserId, expertId));
  return {
    status: profile?.status ?? ('not_started' as const),
    method:
      profile?.last2 != null && profile.currency !== null && profile.country !== null
        ? { country: profile.country, currency: profile.currency, last2: profile.last2 }
        : null,
    attentionCode: profile?.attentionCode ?? null,
    waitingOn: await waitingOn(db, expertId),
  };
}

/**
 * Creates the expert's provider recipient (once) and returns the provider's
 * hosted page. The provider call happens between two short transactions.
 */
export async function startPayoutSetup(
  deps: Deps,
  expertId: string,
  returnPath: string,
): Promise<{ url: string }> {
  const provider = payoutProvider(deps);
  const existing = await retryableTransaction(deps.db, async (tx) => {
    await lockExpertsForPersonalData(tx, [expertId]);
    await tx
      .insert(payoutProfiles)
      .values({ expertUserId: expertId, provider: provider.provider })
      .onConflictDoNothing();
    const [row] = await tx
      .select({ ref: payoutProfiles.providerRecipientRef })
      .from(payoutProfiles)
      .where(eq(payoutProfiles.expertUserId, expertId));
    return row?.ref ?? null;
  });
  let recipientRef = existing;
  if (recipientRef === null) {
    ({ recipientRef } = await provider.createRecipient({
      expertId,
      referenceId: expertId,
      idempotencyKey: payoutKeys.recipient(expertId),
    }));
    await retryableTransaction(deps.db, async (tx) => {
      await lockExpertsForPersonalData(tx, [expertId]);
      await tx
        .update(payoutProfiles)
        .set({
          providerRecipientRef: recipientRef,
          status: sql`CASE WHEN ${payoutProfiles.status} = 'not_started' THEN 'pending' ELSE ${payoutProfiles.status} END`,
          statusChangedAt: sql`now()`,
        })
        .where(eq(payoutProfiles.expertUserId, expertId));
    });
  }
  const returnUrl = new URL(returnPath, deps.env.EXPERT_APP_URL).href;
  return { url: await provider.recipientOnboardingUrl({ recipientRef, returnUrl }) };
}

/**
 * Reads the recipient back from the provider and saves what we may keep.
 * The hosted page's return calls this; with a real provider the
 * `recipient.updated` webhook would too.
 */
export async function syncRecipient(deps: Deps, expertId: string): Promise<void> {
  const [profile] = await deps.db
    .select({ ref: payoutProfiles.providerRecipientRef })
    .from(payoutProfiles)
    .where(eq(payoutProfiles.expertUserId, expertId));
  if (profile?.ref == null) return;
  const recipient = await payoutProvider(deps).getRecipient(profile.ref);
  const method = recipient?.payoutMethod;
  if (method == null) return;
  await retryableTransaction(deps.db, async (tx) => {
    await lockExpertsForPersonalData(tx, [expertId]);
    const [before] = await tx
      .select({ status: payoutProfiles.status, ref: payoutProfiles.providerRecipientRef })
      .from(payoutProfiles)
      .where(eq(payoutProfiles.expertUserId, expertId))
      .for('update');
    if (before?.ref !== profile.ref) return;
    await tx
      .update(payoutProfiles)
      .set({
        status: 'ready',
        attentionCode: null,
        country: method.country,
        currency: method.currency,
        accountLast2: method.last2,
        statusChangedAt: sql`now()`,
      })
      .where(eq(payoutProfiles.expertUserId, expertId));
    if (before.status !== 'ready') {
      await recordModuleEvent(tx, events, {
        actor: { id: expertId, role: 'expert' },
        type: 'payout_profile.completed',
        subjectType: 'payout_profile',
        subjectId: expertId,
        expertId,
      });
    }
  });
}

/** The practice hosted page: only the recipient's own expert may open it. */
export async function fakeSetupPage(deps: Deps, expertId: string, recipientRef: string) {
  const fake = fakeProvider(deps);
  if ((await fake.recipientOwner(recipientRef)) !== expertId) throw unavailable();
  const recipient = await fake.getRecipient(recipientRef);
  return { method: recipient?.payoutMethod ?? null };
}

export async function fakeSetupSubmit(
  deps: Deps,
  expertId: string,
  input: {
    recipientRef: string;
    country: string;
    currency: string;
    accountHolder: string;
    last2: string;
  },
) {
  const fake = fakeProvider(deps);
  if ((await fake.recipientOwner(input.recipientRef)) !== expertId) throw unavailable();
  await fake.addPayoutMethod(input.recipientRef, input);
  await syncRecipient(deps, expertId);
  return myPayoutStatus(deps.db, expertId);
}

/* ------------------------------------------------------------------ */
/* Ops: mark work complete -> invoice -> payout                         */
/* ------------------------------------------------------------------ */

export interface CompleteWorkInput {
  assignmentId: string;
  /** Which piece of work, e.g. `deliverable_1`. The same value never bills twice. */
  workRef: string;
  quantity: number;
  description: string;
}

/**
 * Issues the self-billing invoice and queues its payout, in one transaction.
 * Repeat-safe: the same (assignment, workRef) returns the invoice already made.
 */
export async function completeWork(deps: Deps, opsId: string, input: CompleteWorkInput) {
  const [assignment] = await deps.db
    .select({ expertId: projectAssignments.expertId })
    .from(projectAssignments)
    .where(eq(projectAssignments.id, input.assignmentId));
  if (assignment === undefined) throw unavailable();
  const expertId = assignment.expertId;

  return retryableTransaction(deps.db, async (tx) => {
    await lockExpertsForPersonalData(tx, [expertId], [opsId]);
    const [existing] = await tx
      .select({ invoiceId: expertInvoices.id, payoutId: payouts.id })
      .from(expertInvoices)
      .innerJoin(payouts, eq(payouts.invoiceId, expertInvoices.id))
      .where(
        and(
          eq(expertInvoices.assignmentId, input.assignmentId),
          eq(expertInvoices.workRef, input.workRef),
        ),
      );
    if (existing !== undefined) return { ...existing, created: false };

    const [terms] = await tx
      .select({
        expertId: projectAssignments.expertId,
        status: projectAssignments.status,
        ...termColumns,
      })
      .from(projectAssignments)
      .leftJoin(
        projectAssignmentTerms,
        eq(projectAssignmentTerms.assignmentId, projectAssignments.id),
      )
      .leftJoin(offers, eq(offers.id, projectAssignments.offerId))
      .where(eq(projectAssignments.id, input.assignmentId))
      .for('key share', { of: projectAssignments });
    if (
      terms?.expertId !== expertId ||
      terms.rateMinor === null ||
      terms.currency === null ||
      terms.rateUnit === null
    ) {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'no_terms',
        message: 'This assignment has no saved pay terms, so it cannot be invoiced.',
      });
    }
    if (terms.status === 'removed') {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'assignment_removed',
        message: 'This assignment was removed.',
      });
    }
    let priced: { lines: InvoiceLine[]; totalMinor: number };
    try {
      priced = priceInvoice([
        {
          description: input.description,
          quantity: terms.rateUnit === 'fixed' ? 1 : input.quantity,
          unit: terms.rateUnit,
          unitAmountMinor: terms.rateMinor,
        },
      ]);
    } catch {
      throw new AppError({
        code: 'BAD_REQUEST',
        reason: 'invalid_amount',
        message: 'Check the quantity: the invoice total must be above zero.',
      });
    }
    const year = new Date().getUTCFullYear();
    const seq = await nextInvoiceSeq(tx, year);
    const [invoice] = await tx
      .insert(expertInvoices)
      .values({
        number: invoiceNumber(year, seq),
        year,
        seq,
        expertUserId: expertId,
        assignmentId: input.assignmentId,
        workRef: input.workRef,
        lineItems: priced.lines,
        totalMinor: priced.totalMinor,
        currency: terms.currency,
        createdBy: opsId,
      })
      .returning({ id: expertInvoices.id });
    if (invoice === undefined) throw new Error('invoice was not saved');
    const [payout] = await tx
      .insert(payouts)
      .values({
        invoiceId: invoice.id,
        expertUserId: expertId,
        provider: payoutProvider(deps).provider,
        amountMinor: priced.totalMinor,
        currency: terms.currency,
      })
      .returning({ id: payouts.id });
    if (payout === undefined) throw new Error('payout was not saved');
    const actor = { id: opsId, role: 'ops' as const };
    await recordModuleEvent(tx, events, {
      actor,
      type: 'expert_invoice.issued',
      subjectType: 'expert_invoice',
      subjectId: invoice.id,
      expertId,
      payload: { assignmentId: input.assignmentId },
    });
    await recordModuleEvent(tx, events, {
      actor,
      type: 'payout.requested',
      subjectType: 'payout',
      subjectId: payout.id,
      expertId,
      payload: { invoiceId: invoice.id, attempt: 1 },
    });
    await enqueueSend(tx, payout.id, 1);
    return { invoiceId: invoice.id, payoutId: payout.id, created: true };
  });
}

/**
 * The agreed pay: the assignment's saved terms (from project consent), or
 * else the accepted offer it came from.
 */
const termColumns = {
  rateMinor: sql<number | null>`coalesce(${projectAssignmentTerms.rateMinor}, ${offers.rateMinor})`,
  currency: sql<string | null>`coalesce(${projectAssignmentTerms.currency}, ${offers.currency})`,
  rateUnit: sql<RateUnit | null>`coalesce(${projectAssignmentTerms.rateUnit}, ${offers.rateUnit})`,
};

/** Gapless: the counter row is locked until commit and rolls back with the invoice. */
async function nextInvoiceSeq(tx: Tx, year: number): Promise<number> {
  const [row] = await tx
    .insert(expertInvoiceCounters)
    .values({ year, lastSeq: 1 })
    .onConflictDoUpdate({
      target: expertInvoiceCounters.year,
      set: { lastSeq: sql`${expertInvoiceCounters.lastSeq} + 1` },
    })
    .returning({ seq: expertInvoiceCounters.lastSeq });
  if (row === undefined) throw new Error('invoice counter was not saved');
  return row.seq;
}

function enqueueSend(tx: Tx, payoutId: string, attempt: number) {
  return enqueueInTx(
    tx,
    'payouts.send_payout',
    { payoutId, attempt },
    { dedupeKey: `payouts.send:${payoutId}:${attempt}` },
  );
}

/**
 * Tries a returned or failed payout again, as attempt + 1. Safe to run twice:
 * the second call finds the payout queued and changes nothing.
 */
export async function retryPayout(deps: Deps, opsId: string, payoutId: string) {
  const [found] = await deps.db
    .select({ expertId: payouts.expertUserId })
    .from(payouts)
    .where(eq(payouts.id, payoutId));
  if (found === undefined) throw unavailable();
  return retryableTransaction(deps.db, async (tx) => {
    await lockExpertsForPersonalData(tx, [found.expertId], [opsId]);
    const [payout] = await tx
      .select({ status: payouts.status, attempt: payouts.attempt, invoiceId: payouts.invoiceId })
      .from(payouts)
      .where(eq(payouts.id, payoutId))
      .for('update');
    if (payout === undefined) throw unavailable();
    if (!canRetryPayout(payout.status)) {
      return { retried: false, status: payout.status, attempt: payout.attempt };
    }
    const attempt = payout.attempt + 1;
    await tx
      .update(payouts)
      .set({ status: 'queued', attempt, failureCode: null, statusChangedAt: sql`now()` })
      .where(eq(payouts.id, payoutId));
    await recordModuleEvent(tx, events, {
      actor: { id: opsId, role: 'ops' },
      type: 'payout.requested',
      subjectType: 'payout',
      subjectId: payoutId,
      expertId: found.expertId,
      payload: { invoiceId: payout.invoiceId, attempt },
    });
    await enqueueSend(tx, payoutId, attempt);
    return { retried: true, status: 'queued' as const, attempt };
  });
}

/* ------------------------------------------------------------------ */
/* Worker: provider calls                                               */
/* ------------------------------------------------------------------ */

type WorkerCtx = Pick<JobContext, 'db' | 'env' | 'log'>;

async function loadPayout(db: Db, payoutId: string) {
  const [row] = await db
    .select({
      id: payouts.id,
      status: payouts.status,
      attempt: payouts.attempt,
      expertId: payouts.expertUserId,
      amountMinor: payouts.amountMinor,
      currency: payouts.currency,
      providerPaymentRef: payouts.providerPaymentRef,
      invoiceId: expertInvoices.id,
      invoiceNumber: expertInvoices.number,
      lineItems: expertInvoices.lineItems,
      recipientRef: payoutProfiles.providerRecipientRef,
      profileStatus: payoutProfiles.status,
    })
    .from(payouts)
    .innerJoin(expertInvoices, eq(expertInvoices.id, payouts.invoiceId))
    .leftJoin(payoutProfiles, eq(payoutProfiles.expertUserId, payouts.expertUserId))
    .where(eq(payouts.id, payoutId));
  return row;
}

/** Sends one attempt to the provider. Every provider call is keyed, so redelivery is safe. */
export async function sendPayout(
  { payoutId, attempt }: { payoutId: string; attempt: number },
  ctx: WorkerCtx,
): Promise<void> {
  const payout = await loadPayout(ctx.db, payoutId);
  if (payout?.status !== 'queued' || payout.attempt !== attempt) return;
  if (payout.recipientRef == null || payout.profileStatus === 'not_started') {
    await settle(ctx, payout, attempt, {
      paymentRef: null,
      status: 'failed',
      failureCode: 'recipient_incomplete',
    });
    return;
  }
  const provider = payoutProvider(ctx);
  const lines = payout.lineItems as InvoiceLine[];
  const { invoiceRef } = await provider.createInvoice({
    recipientRef: payout.recipientRef,
    invoiceNumber: payout.invoiceNumber,
    currency: payout.currency,
    lines: lines.map(({ description, amountMinor }) => ({ description, amountMinor })),
    idempotencyKey: payoutKeys.invoice(payout.invoiceId),
  });
  const payment = await provider.payInvoice({
    invoiceRef,
    amountMinor: payout.amountMinor,
    currency: payout.currency,
    idempotencyKey: payoutKeys.payment(payoutId, attempt),
  });
  if (payment.status !== 'processing') {
    await settle(ctx, payout, attempt, payment, invoiceRef);
    return;
  }
  await retryableTransaction(ctx.db, async (tx) => {
    const moved = await tx
      .update(payouts)
      .set({
        status: 'processing',
        providerInvoiceRef: invoiceRef,
        providerPaymentRef: payment.paymentRef,
        statusChangedAt: sql`now()`,
      })
      .where(
        and(eq(payouts.id, payoutId), eq(payouts.status, 'queued'), eq(payouts.attempt, attempt)),
      )
      .returning({ id: payouts.id });
    if (moved.length === 0) return;
    await enqueueCheck(tx, payoutId, attempt, 1);
  });
}

function enqueueCheck(tx: Tx, payoutId: string, attempt: number, check: number) {
  return enqueueInTx(
    tx,
    'payouts.check_payout',
    { payoutId, attempt, check },
    {
      dedupeKey: `payouts.check:${payoutId}:${attempt}:${check}`,
      delaySeconds: CHECK_EVERY_SECONDS,
    },
  );
}

/** Reads a processing payment. Final answers are saved once; otherwise it looks again later. */
export async function checkPayout(
  { payoutId, attempt, check }: { payoutId: string; attempt: number; check: number },
  ctx: WorkerCtx,
): Promise<void> {
  const payout = await loadPayout(ctx.db, payoutId);
  if (payout?.status !== 'processing' || payout.attempt !== attempt) return;
  if (payout.providerPaymentRef === null) return;
  const payment = await payoutProvider(ctx).getPayment(payout.providerPaymentRef);
  if (payment === undefined) {
    ctx.log.warn({ payoutId }, 'payout payment is unknown to the provider');
    return;
  }
  if (payment.status === 'processing') {
    if (check >= MAX_CHECKS) {
      ctx.log.warn({ payoutId, attempt }, 'payout still processing; stopped checking');
      return;
    }
    await retryableTransaction(ctx.db, (tx) => enqueueCheck(tx, payoutId, attempt, check + 1));
    return;
  }
  await settle(ctx, payout, attempt, payment);
}

/** Saves a final provider answer once, with its event, and the paid email when paid. */
async function settle(
  ctx: WorkerCtx,
  payout: { id: string; expertId: string; invoiceId: string },
  attempt: number,
  payment: Omit<PayoutPayment, 'paymentRef'> & { paymentRef: string | null },
  invoiceRef?: string,
): Promise<void> {
  const status = payment.status;
  if (status === 'processing') return;
  const failureCode: PayoutFailureCode | null =
    status === 'paid' ? null : (payment.failureCode ?? 'provider_rejected');
  await retryableTransaction(ctx.db, async (tx) => {
    await lockExpertsForPersonalData(tx, [payout.expertId]);
    const moved = await tx
      .update(payouts)
      .set({
        status,
        failureCode,
        paidAt: status === 'paid' ? sql`now()` : null,
        statusChangedAt: sql`now()`,
        ...(payment.paymentRef === null ? {} : { providerPaymentRef: payment.paymentRef }),
        ...(invoiceRef === undefined ? {} : { providerInvoiceRef: invoiceRef }),
      })
      .where(
        and(
          eq(payouts.id, payout.id),
          inArray(payouts.status, ['queued', 'processing']),
          eq(payouts.attempt, attempt),
        ),
      )
      .returning({ id: payouts.id });
    if (moved.length === 0) return;

    if (status === 'paid') {
      await tx
        .update(expertInvoices)
        .set({ status: 'paid', paidAt: sql`now()` })
        .where(and(eq(expertInvoices.id, payout.invoiceId), eq(expertInvoices.status, 'issued')));
      await recordModuleEvent(tx, events, {
        actor: null,
        type: 'payout.paid',
        subjectType: 'payout',
        subjectId: payout.id,
        expertId: payout.expertId,
        payload: { attempt },
      });
      const [paid] = await tx
        .select({
          fullName: users.fullName,
          amountMinor: payouts.amountMinor,
          currency: payouts.currency,
          invoiceNumber: expertInvoices.number,
        })
        .from(payouts)
        .innerJoin(expertInvoices, eq(expertInvoices.id, payouts.invoiceId))
        .innerJoin(users, eq(users.id, payouts.expertUserId))
        .where(eq(payouts.id, payout.id));
      // Queued in this transaction; the worker sends it (`email.send`), at most once per payout.
      if (paid !== undefined) {
        await sendTemplatedEmail(tx, {
          to: { userId: payout.expertId },
          template: 'payout.sent',
          vars: {
            firstName: paid.fullName.split(/\s+/)[0] || 'there',
            amountMinor: paid.amountMinor,
            currency: paid.currency,
            invoiceNumber: paid.invoiceNumber,
            invoiceUrl: new URL(`/payments/${payout.invoiceId}`, ctx.env.EXPERT_APP_URL).href,
            // Only the practice provider exists today (`provider.ts`): say so in the email.
            practice: payoutProvider(ctx).provider === 'fake',
          },
          dedupeKey: `payout.sent:${payout.id}`,
        });
      }
      return;
    }

    const code = failureCode ?? 'provider_rejected';
    // The expert has to fix their details before a retry can work.
    await tx
      .update(payoutProfiles)
      .set({ status: 'needs_attention', attentionCode: code, statusChangedAt: sql`now()` })
      .where(
        and(
          eq(payoutProfiles.expertUserId, payout.expertId),
          inArray(payoutProfiles.status, ['ready', 'needs_attention']),
        ),
      );
    await recordModuleEvent(tx, events, {
      actor: null,
      type: status === 'returned' ? 'payout.returned' : 'payout.failed',
      subjectType: 'payout',
      subjectId: payout.id,
      expertId: payout.expertId,
      payload: { attempt, failureCode: code },
    });
  });
  ctx.log.info({ payoutId: payout.id, attempt, status }, 'payout settled');
}

/* ------------------------------------------------------------------ */
/* Reads                                                                */
/* ------------------------------------------------------------------ */

const invoiceColumns = {
  invoiceId: expertInvoices.id,
  number: expertInvoices.number,
  totalMinor: expertInvoices.totalMinor,
  currency: expertInvoices.currency,
  invoiceStatus: expertInvoices.status,
  issuedAt: expertInvoices.issuedAt,
  paidAt: expertInvoices.paidAt,
  workRef: expertInvoices.workRef,
  payoutId: payouts.id,
  payoutStatus: payouts.status,
  attempt: payouts.attempt,
  failureCode: payouts.failureCode,
  projectName: projects.name,
};

/** The expert's own invoices and payouts, newest first. No provider refs. */
export function myPayments(db: Db, expertId: string) {
  return db
    .select(invoiceColumns)
    .from(expertInvoices)
    .innerJoin(payouts, eq(payouts.invoiceId, expertInvoices.id))
    .innerJoin(projectAssignments, eq(projectAssignments.id, expertInvoices.assignmentId))
    .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
    .where(eq(expertInvoices.expertUserId, expertId))
    .orderBy(sql`${expertInvoices.issuedAt} DESC`, sql`${expertInvoices.id} DESC`)
    .limit(200);
}

const PAYMENT_ORDER: Keyset = {
  sort: expertInvoices.issuedAt,
  cast: 'timestamptz',
  id: expertInvoices.id,
  direction: 'desc',
};

/**
 * The expert's own invoices and payouts, newest first, 20 at a time (Payments page). Backed by
 * `expert_invoices_expert_idx`.
 */
export async function myPaymentsPage(
  db: Db,
  expertId: string,
  input: { cursor?: string | undefined; limit?: number } = {},
) {
  const limit = clampLimit(input.limit, 20);
  const rows = await db
    .select({ ...invoiceColumns, pageKey: keysetKey(PAYMENT_ORDER) })
    .from(expertInvoices)
    .innerJoin(payouts, eq(payouts.invoiceId, expertInvoices.id))
    .innerJoin(projectAssignments, eq(projectAssignments.id, expertInvoices.assignmentId))
    .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
    .where(and(eq(expertInvoices.expertUserId, expertId), keysetAfter(PAYMENT_ORDER, input.cursor)))
    .orderBy(...keysetOrder(PAYMENT_ORDER))
    .limit(limit + 1);
  return toPage(
    rows,
    limit,
    (row) => [row.pageKey, row.invoiceId],
    ({ pageKey: _pageKey, ...row }) => row,
  );
}

/** One invoice, for its printable page. Experts may read only their own. */
export async function invoiceView(db: Db, invoiceId: string, expertId: string | null) {
  const [row] = await db
    .select({
      ...invoiceColumns,
      lineItems: expertInvoices.lineItems,
      expertId: expertInvoices.expertUserId,
      expertName: sql<string>`(SELECT full_name FROM users WHERE id = ${expertInvoices.expertUserId})`,
    })
    .from(expertInvoices)
    .innerJoin(payouts, eq(payouts.invoiceId, expertInvoices.id))
    .innerJoin(projectAssignments, eq(projectAssignments.id, expertInvoices.assignmentId))
    .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
    .where(eq(expertInvoices.id, invoiceId));
  if (row === undefined || (expertId !== null && row.expertId !== expertId)) throw unavailable();
  return { ...row, lineItems: row.lineItems as InvoiceLine[] };
}

/** Ops: every assignment with pay terms, and the payouts made for it. */
export async function opsAssignments(db: Db) {
  const rows = await db
    .select({
      assignmentId: projectAssignments.id,
      assignmentStatus: projectAssignments.status,
      expertId: projectAssignments.expertId,
      expertName: sql<string>`(SELECT full_name FROM users WHERE id = ${projectAssignments.expertId})`,
      projectName: projects.name,
      ...termColumns,
      payoutReadiness: payoutProfiles.status,
    })
    .from(projectAssignments)
    .leftJoin(
      projectAssignmentTerms,
      eq(projectAssignmentTerms.assignmentId, projectAssignments.id),
    )
    .leftJoin(offers, eq(offers.id, projectAssignments.offerId))
    .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
    .leftJoin(payoutProfiles, eq(payoutProfiles.expertUserId, projectAssignments.expertId))
    .orderBy(sql`${projectAssignments.assignedAt} DESC`)
    .limit(300);
  const ids = rows.map(({ assignmentId }) => assignmentId);
  const invoices =
    ids.length === 0
      ? []
      : await db
          .select({ ...invoiceColumns, assignmentId: expertInvoices.assignmentId })
          .from(expertInvoices)
          .innerJoin(payouts, eq(payouts.invoiceId, expertInvoices.id))
          .innerJoin(projectAssignments, eq(projectAssignments.id, expertInvoices.assignmentId))
          .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
          .where(inArray(expertInvoices.assignmentId, ids))
          .orderBy(sql`${expertInvoices.issuedAt} ASC`);
  return rows.map((row) => ({
    ...row,
    payoutReadiness: row.payoutReadiness ?? 'not_started',
    payouts: invoices.filter(({ assignmentId }) => assignmentId === row.assignmentId),
  }));
}

/** Ops expert record: readiness and payment history. */
export async function expertPayoutSummary(db: Db, expertId: string) {
  const status = await myPayoutStatus(db, expertId);
  return { status: status.status, method: status.method, payments: await myPayments(db, expertId) };
}
