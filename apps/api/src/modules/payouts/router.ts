import { z } from 'zod';
import { pageFields } from '../../core/paging.js';
import { expertProcedure, opsProcedure, router } from '../../trpc.js';
import { opsPayoutsPage, PAY_STATES, payAllReady, readyPreview } from './bulk.js';
import {
  completeWork,
  expertPayoutSummary,
  fakeSetupPage,
  fakeSetupSubmit,
  invoiceView,
  myPaymentsPage,
  myPayoutStatus,
  opsAssignments,
  retryPayout,
  startPayoutSetup,
  syncRecipient,
} from './payouts.js';

const id = z.uuid();
const recipientRef = z.string().regex(/^fake-rcp-[0-9a-f-]{36}$/);
/** A path inside the expert app to come back to after the hosted page. */
const returnPath = z
  .string()
  .max(200)
  .regex(/^\/[A-Za-z0-9/_-]*$/);

const payoutFilter = z.strictObject({
  status: z.enum(PAY_STATES).optional(),
  projectId: id.optional(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});
const bulkQuantity = z.number().positive().max(10_000);

/** Payouts. Experts see only their own; bank details never reach us at all. */
export const payoutsRouter = router({
  /** The "while you wait" card and the Payments page header. */
  myStatus: expertProcedure.query(({ ctx }) => myPayoutStatus(ctx.db, ctx.user.id)),

  /** Starts (or resumes) setup and returns the provider's hosted page. */
  startSetup: expertProcedure
    .input(z.strictObject({ returnPath: returnPath.default('/payments') }))
    .mutation(({ ctx, input }) => startPayoutSetup(ctx, ctx.user.id, input.returnPath)),

  /** Back from the hosted page: read what the provider now has. */
  refresh: expertProcedure.mutation(async ({ ctx }) => {
    await syncRecipient(ctx, ctx.user.id);
    return myPayoutStatus(ctx.db, ctx.user.id);
  }),

  /** The expert's own invoices and payouts, 20 at a time, newest first. */
  myPayments: expertProcedure
    .input(
      z.strictObject({ cursor: pageFields(20).cursor, limit: pageFields(20).limit }).optional(),
    )
    .query(({ ctx, input }) => myPaymentsPage(ctx.db, ctx.user.id, input)),

  myInvoice: expertProcedure
    .input(z.strictObject({ invoiceId: id }))
    .query(({ ctx, input }) => invoiceView(ctx.db, input.invoiceId, ctx.user.id)),

  /** The practice hosted page (fake provider only). */
  fakeSetupPage: expertProcedure
    .input(z.strictObject({ recipientRef }))
    .query(({ ctx, input }) => fakeSetupPage(ctx, ctx.user.id, input.recipientRef)),

  /** Only made-up values: two digits, never an account number. */
  fakeSetupSubmit: expertProcedure
    .input(
      z.strictObject({
        recipientRef,
        country: z.string().regex(/^[A-Z]{2}$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
        accountHolder: z.string().trim().min(1).max(100),
        last2: z.string().regex(/^[0-9]{2}$/),
      }),
    )
    .mutation(({ ctx, input }) => fakeSetupSubmit(ctx, ctx.user.id, input)),

  /** Ops: payout status per assignment. */
  assignments: opsProcedure.query(({ ctx }) => opsAssignments(ctx.db)),

  /** Ops: one page (50) of assignments for the filter, with counts and totals per currency. */
  page: opsProcedure
    .input(
      z.strictObject({
        filter: payoutFilter.default({}),
        page: z.number().int().min(1).max(10_000).default(1),
      }),
    )
    .query(({ ctx, input }) => opsPayoutsPage(ctx.db, input.filter, input.page)),

  /** Ops: every approved work item bulk pay would bill for the filter, totals and hash. */
  readyPreview: opsProcedure
    .input(z.strictObject({ filter: payoutFilter.default({}), quantity: bulkQuantity }))
    .query(({ ctx, input }) => readyPreview(ctx.db, input.filter, input.quantity)),

  /**
   * Ops: pays every approved work item in the preview ops confirmed. Refused unless
   * `previewHash` still matches (C49). Same batchId = same batch.
   */
  payAllReady: opsProcedure
    .input(
      z.strictObject({
        filter: payoutFilter.default({}),
        quantity: bulkQuantity,
        batchId: id,
        previewHash: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .mutation(({ ctx, input }) => payAllReady(ctx, ctx.user.id, input)),

  /** Ops: marks a piece of work complete. Issues the invoice and queues the payout. */
  completeWork: opsProcedure
    .input(
      z.strictObject({
        assignmentId: id,
        workRef: z
          .string()
          .regex(/^[a-z][a-z0-9_]*$/)
          .max(60),
        quantity: z.number().positive().max(10_000),
        description: z.string().trim().min(1).max(200),
      }),
    )
    .mutation(({ ctx, input }) => completeWork(ctx, ctx.user.id, input)),

  /** Ops: tries a returned or failed payout again. Safe to click twice. */
  retry: opsProcedure
    .input(z.strictObject({ payoutId: id }))
    .mutation(({ ctx, input }) => retryPayout(ctx, ctx.user.id, input.payoutId)),

  /** Ops: one invoice, for the same printable view. */
  invoice: opsProcedure
    .input(z.strictObject({ invoiceId: id }))
    .query(({ ctx, input }) => invoiceView(ctx.db, input.invoiceId, null)),

  /** Ops expert record: readiness and payment history. */
  expertSummary: opsProcedure
    .input(z.strictObject({ expertId: id }))
    .query(({ ctx, input }) => expertPayoutSummary(ctx.db, input.expertId)),
});
