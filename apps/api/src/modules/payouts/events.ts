import { expertInvoices, payoutProfiles, payouts } from '@aptura/db';
import { PAYOUT_FAILURE_CODES } from '@aptura/ports';
import { eq } from 'drizzle-orm';
import { defineEvents, withEventChecks } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

/*
 * IDs, attempt numbers and fixed codes only. No amounts (an expert's pay is
 * personal and events can't be erased), no bank data, no provider messages.
 */
export const events = withEventChecks(
  defineEvents({
    'payout_profile.completed': { subjectType: 'payout_profile', payload: {} },
    'expert_invoice.issued': {
      subjectType: 'expert_invoice',
      payload: { assignmentId: f.id() },
    },
    'payout.requested': {
      subjectType: 'payout',
      payload: { invoiceId: f.id(), attempt: f.number() },
    },
    'payout.paid': { subjectType: 'payout', payload: { attempt: f.number() } },
    'payout.returned': {
      subjectType: 'payout',
      payload: { attempt: f.number(), failureCode: f.enum(PAYOUT_FAILURE_CODES) },
    },
    'payout.failed': {
      subjectType: 'payout',
      payload: { attempt: f.number(), failureCode: f.enum(PAYOUT_FAILURE_CODES) },
    },
  }),
  {
    'payout_profile.completed': async (tx, event) => {
      if (event.actor !== null && event.actor.id !== event.subjectId) return false;
      const [row] = await tx
        .select({ status: payoutProfiles.status })
        .from(payoutProfiles)
        .where(eq(payoutProfiles.expertUserId, event.subjectId));
      return row?.status === 'ready' && event.expertId === event.subjectId;
    },
    'expert_invoice.issued': async (tx, event, { assignmentId }) => {
      if (event.actor?.role !== 'ops') return false;
      const [row] = await tx
        .select({ assignmentId: expertInvoices.assignmentId, expert: expertInvoices.expertUserId })
        .from(expertInvoices)
        .where(eq(expertInvoices.id, event.subjectId));
      return row?.assignmentId === assignmentId && row.expert === event.expertId;
    },
    'payout.requested': async (tx, event, { invoiceId, attempt }) => {
      if (event.actor?.role !== 'ops') return false;
      const [row] = await tx
        .select({
          invoiceId: payouts.invoiceId,
          attempt: payouts.attempt,
          expert: payouts.expertUserId,
        })
        .from(payouts)
        .where(eq(payouts.id, event.subjectId));
      return (
        row?.invoiceId === invoiceId && row.attempt === attempt && row.expert === event.expertId
      );
    },
    'payout.paid': async (tx, event, { attempt }) => {
      if (event.actor !== null) return false;
      const [row] = await tx
        .select({ status: payouts.status, attempt: payouts.attempt })
        .from(payouts)
        .where(eq(payouts.id, event.subjectId));
      return row?.status === 'paid' && row.attempt === attempt;
    },
    'payout.returned': async (tx, event, { attempt, failureCode }) => {
      if (event.actor !== null) return false;
      const [row] = await tx
        .select({ status: payouts.status, attempt: payouts.attempt, code: payouts.failureCode })
        .from(payouts)
        .where(eq(payouts.id, event.subjectId));
      return row?.status === 'returned' && row.attempt === attempt && row.code === failureCode;
    },
    'payout.failed': async (tx, event, { attempt, failureCode }) => {
      if (event.actor !== null) return false;
      const [row] = await tx
        .select({ status: payouts.status, attempt: payouts.attempt, code: payouts.failureCode })
        .from(payouts)
        .where(eq(payouts.id, event.subjectId));
      return row?.status === 'failed' && row.attempt === attempt && row.code === failureCode;
    },
  },
);
