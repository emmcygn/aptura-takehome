import {
  expertInvoiceCounters,
  expertInvoices,
  fakePayoutRecords,
  offers,
  payoutProfiles,
  payouts,
  projectAssignments,
  users,
  type Db,
} from '@aptura/db';
import { invoiceNumber, priceInvoice } from '@aptura/domain';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';

/*
 * Made-up payout data for the demo, added after the core seed. Repeat-safe:
 * it does nothing once any payout profile exists. Nobody here is real and no
 * bank details exist anywhere: just fake recipient refs and two digits.
 *
 * - 5 payout-ready experts, 2 pending (started, not finished)
 * - Ines: 3 paid invoices for her past pilot, then 1 payout the bank
 *   returned, so her profile needs attention (6th profile)
 * - Jonas and Keiko (both staffed) are left untouched: they are the live
 *   demo ("while you wait" card, then ops marks their work complete).
 */
const READY = [
  'ines.castillo@example.com',
  'liora.venn@example.com',
  'niko.arlen@example.com',
  'tamsin.vale@example.com',
  'soren.quill@example.com',
  'priya.noll@example.com',
];
const PENDING = ['elena.petrova@example.com', 'grace.nakamura@example.com'];
const OPS = 'olivia.park@aptura.test';

export async function seedPayouts(db: Db): Promise<void> {
  const [any] = await db.select({ id: payoutProfiles.expertUserId }).from(payoutProfiles).limit(1);
  if (any !== undefined) return;
  const people = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(inArray(users.email, [...READY, ...PENDING, OPS]));
  const idOf = new Map(people.map(({ id, email }) => [email, id]));
  const ops = idOf.get(OPS);
  if (ops === undefined) return;

  await db.transaction(async (tx) => {
    for (const [index, email] of READY.entries()) {
      const expertId = idOf.get(email);
      if (expertId === undefined) continue;
      const ref = `fake-rcp-${randomUUID()}`;
      const last2 = String(10 + index * 17).slice(-2);
      await tx.insert(fakePayoutRecords).values({
        ref,
        kind: 'recipient',
        expertUserId: expertId,
        idempotencyKey: `aptura:recipient:${expertId}`,
        value: {
          referenceId: expertId,
          payoutMethod: {
            country: 'GB',
            currency: 'GBP',
            last2,
            simulate: email.startsWith('ines.') ? 'returned' : null,
          },
        },
      });
      await tx.insert(payoutProfiles).values({
        expertUserId: expertId,
        providerRecipientRef: ref,
        status: 'ready',
        country: 'GB',
        currency: 'GBP',
        accountLast2: last2,
      });
    }
    for (const email of PENDING) {
      const expertId = idOf.get(email);
      if (expertId === undefined) continue;
      const ref = `fake-rcp-${randomUUID()}`;
      await tx.insert(fakePayoutRecords).values({
        ref,
        kind: 'recipient',
        expertUserId: expertId,
        idempotencyKey: `aptura:recipient:${expertId}`,
        value: { referenceId: expertId, payoutMethod: null },
      });
      await tx
        .insert(payoutProfiles)
        .values({ expertUserId: expertId, providerRecipientRef: ref, status: 'pending' });
    }

    const ines = idOf.get('ines.castillo@example.com');
    const year = new Date().getUTCFullYear();
    let seq = 0;
    const invoiceFor = async (
      expertId: string,
      workRef: string,
      description: string,
      hours: number,
      outcome: 'paid' | 'returned',
      daysAgo: number,
    ) => {
      const [assignment] = await tx
        .select({
          id: projectAssignments.id,
          rateMinor: offers.rateMinor,
          currency: offers.currency,
        })
        .from(projectAssignments)
        .leftJoin(offers, eq(offers.id, projectAssignments.offerId))
        .where(eq(projectAssignments.expertId, expertId))
        .orderBy(sql`${projectAssignments.assignedAt} DESC`)
        .limit(1);
      if (assignment === undefined) return;
      const rate = assignment.rateMinor ?? 9_000;
      const currency = assignment.currency ?? 'GBP';
      const priced = priceInvoice([
        { description, quantity: hours, unit: 'hour', unitAmountMinor: rate },
      ]);
      seq += 1;
      const issuedAt = sql`now() - make_interval(days => ${daysAgo})`;
      const [invoice] = await tx
        .insert(expertInvoices)
        .values({
          number: invoiceNumber(year, seq),
          year,
          seq,
          expertUserId: expertId,
          assignmentId: assignment.id,
          workRef,
          lineItems: priced.lines,
          totalMinor: priced.totalMinor,
          currency,
          status: outcome === 'paid' ? 'paid' : 'issued',
          issuedAt,
          paidAt: outcome === 'paid' ? issuedAt : null,
          createdBy: ops,
        })
        .returning({ id: expertInvoices.id });
      if (invoice === undefined) return;
      await tx.insert(payouts).values({
        invoiceId: invoice.id,
        expertUserId: expertId,
        providerPaymentRef: `fake-pmt-${randomUUID()}`,
        status: outcome,
        failureCode: outcome === 'returned' ? 'account_returned' : null,
        amountMinor: priced.totalMinor,
        currency,
        requestedAt: issuedAt,
        statusChangedAt: issuedAt,
        paidAt: outcome === 'paid' ? issuedAt : null,
      });
    };
    if (ines !== undefined) {
      await invoiceFor(ines, 'pilot_batch_1', 'Pilot audit: batch 1 (made-up)', 6, 'paid', 21);
      await invoiceFor(ines, 'pilot_batch_2', 'Pilot audit: batch 2 (made-up)', 7.5, 'paid', 14);
      await invoiceFor(ines, 'pilot_batch_3', 'Pilot audit: batch 3 (made-up)', 5, 'paid', 7);
      await invoiceFor(
        ines,
        'pilot_final',
        'Pilot audit: final report (made-up)',
        4,
        'returned',
        3,
      );
      await tx
        .update(payoutProfiles)
        .set({ status: 'needs_attention', attentionCode: 'account_returned' })
        .where(and(eq(payoutProfiles.expertUserId, ines)));
    }
    if (seq > 0) {
      await tx
        .insert(expertInvoiceCounters)
        .values({ year, lastSeq: seq })
        .onConflictDoUpdate({
          target: expertInvoiceCounters.year,
          set: { lastSeq: sql`greatest(${expertInvoiceCounters.lastSeq}, ${seq})` },
        });
    }
  });
}
