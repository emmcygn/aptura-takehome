import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { newId } from './ids.js';
import {
  expertInvoiceCounters,
  expertInvoices,
  fakePayoutRecords,
  payoutProfiles,
  payouts,
  projectAssignments,
} from './schema/index.js';
import { makeProject, makeUser, rejectionOf, SQLSTATE } from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

let database: TestDatabase;
let db: Db;
let opsId: string;
let expertId: string;
let assignmentId: string;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url);
  opsId = (await makeUser(db, 'ops')).id;
  expertId = (await makeUser(db, 'expert')).id;
  const project = await makeProject(db, opsId);
  const [assignment] = await db
    .insert(projectAssignments)
    .values({ projectId: project.id, expertId, assignedBy: opsId })
    .returning();
  if (!assignment) throw new Error('no assignment');
  assignmentId = assignment.id;
});

afterAll(async () => {
  await db?.$client.end();
  await database?.drop();
});

const line = { description: 'Made-up review', quantity: 2, unit: 'hour', unitAmountMinor: 5000 };

function invoice(seq: number, fields: Partial<typeof expertInvoices.$inferInsert> = {}) {
  return {
    number: `APT-SB-2026-${String(seq).padStart(4, '0')}`,
    year: 2026,
    seq,
    expertUserId: expertId,
    assignmentId,
    workRef: `deliverable_${seq}`,
    lineItems: [{ ...line, amountMinor: 10000 }],
    totalMinor: 10000,
    currency: 'GBP',
    createdBy: opsId,
    ...fields,
  };
}

async function insertInvoice(
  seq: number,
  fields: Partial<typeof expertInvoices.$inferInsert> = {},
) {
  const [row] = await db.insert(expertInvoices).values(invoice(seq, fields)).returning();
  if (!row) throw new Error('no invoice');
  return row;
}

describe('payout_profiles', () => {
  it('keeps at most the last two digits of an account', async () => {
    const rejection = await rejectionOf(
      db.insert(payoutProfiles).values({ expertUserId: expertId, accountLast2: '1234' }),
    );
    expect(rejection.code).toBe('22001'); // char(2): value too long

    const letters = await rejectionOf(
      db.insert(payoutProfiles).values({ expertUserId: expertId, accountLast2: 'ab' }),
    );
    expect(letters).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'payout_profiles_last2_check',
    });
  });

  it('is ready only with a provider recipient, country, currency and last two digits', async () => {
    const rejection = await rejectionOf(
      db.insert(payoutProfiles).values({ expertUserId: expertId, status: 'ready' }),
    );
    expect(rejection.constraint).toBe('payout_profiles_ready_check');

    await db.insert(payoutProfiles).values({
      expertUserId: expertId,
      status: 'ready',
      providerRecipientRef: `fake-rcp-${newId()}`,
      country: 'GB',
      currency: 'GBP',
      accountLast2: '00',
    });
    const attention = await rejectionOf(
      db
        .update(payoutProfiles)
        .set({ status: 'needs_attention' })
        .where(eq(payoutProfiles.expertUserId, expertId)),
    );
    expect(attention.constraint).toBe('payout_profiles_attention_check');
  });
});

describe('expert_invoices', () => {
  it('numbers invoices APT-SB-<year>-<seq>, unique per year', async () => {
    await insertInvoice(1);
    const wrong = await rejectionOf(
      db.insert(expertInvoices).values(invoice(2, { number: 'APT-SB-2026-9999' })),
    );
    expect(wrong.constraint).toBe('expert_invoices_number_check');
    const repeat = await rejectionOf(
      db.insert(expertInvoices).values(invoice(1, { workRef: 'another' })),
    );
    expect(repeat.code).toBe(SQLSTATE.uniqueViolation);
  });

  it('bills a piece of work on an assignment once', async () => {
    await insertInvoice(3, { workRef: 'final_report' });
    const twice = await rejectionOf(
      db.insert(expertInvoices).values(invoice(4, { workRef: 'final_report' })),
    );
    expect(twice).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'expert_invoices_work_unique',
    });
  });

  it('is always self-billing, positive and has line items', async () => {
    expect(
      (await rejectionOf(db.insert(expertInvoices).values(invoice(5, { selfBilling: false }))))
        .constraint,
    ).toBe('expert_invoices_self_billing_check');
    expect(
      (await rejectionOf(db.insert(expertInvoices).values(invoice(5, { totalMinor: 0 }))))
        .constraint,
    ).toBe('expert_invoices_total_check');
    expect(
      (await rejectionOf(db.insert(expertInvoices).values(invoice(5, { lineItems: [] }))))
        .constraint,
    ).toBe('expert_invoices_lines_check');
  });

  it('hands out gapless numbers from the yearly counter, rolled back with the invoice', async () => {
    const next = async (tx: Pick<Db, 'insert'>) => {
      const [row] = await tx
        .insert(expertInvoiceCounters)
        .values({ year: 2030, lastSeq: 1 })
        .onConflictDoUpdate({
          target: expertInvoiceCounters.year,
          set: { lastSeq: sql`${expertInvoiceCounters.lastSeq} + 1` },
        })
        .returning({ seq: expertInvoiceCounters.lastSeq });
      return row?.seq;
    };
    expect(await next(db)).toBe(1);
    await expect(
      db.transaction(async (tx) => {
        expect(await next(tx)).toBe(2);
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    expect(await next(db)).toBe(2);
  });
});

describe('payouts', () => {
  it('pays an invoice through one payout row', async () => {
    const paid = await insertInvoice(6);
    const values = {
      invoiceId: paid.id,
      expertUserId: expertId,
      amountMinor: 10000,
      currency: 'GBP',
    };
    await db.insert(payouts).values(values);
    expect((await rejectionOf(db.insert(payouts).values(values))).constraint).toBe(
      'payouts_invoice_unique',
    );
  });

  it('needs a fixed failure code when returned, and a paid time when paid', async () => {
    const target = await insertInvoice(7);
    const [row] = await db
      .insert(payouts)
      .values({ invoiceId: target.id, expertUserId: expertId, amountMinor: 10000, currency: 'GBP' })
      .returning();
    if (!row) throw new Error('no payout');
    const where = eq(payouts.id, row.id);
    const ref = `fake-pmt-${newId()}`;
    expect(
      (
        await rejectionOf(
          db.update(payouts).set({ status: 'returned', providerPaymentRef: ref }).where(where),
        )
      ).constraint,
    ).toBe('payouts_failure_check');
    expect(
      (
        await rejectionOf(
          db
            .update(payouts)
            .set({ status: 'returned', providerPaymentRef: ref, failureCode: 'Bank said no!' })
            .where(where),
        )
      ).constraint,
    ).toBe('payouts_failure_code_check');
    expect(
      (
        await rejectionOf(
          db.update(payouts).set({ status: 'paid', providerPaymentRef: ref }).where(where),
        )
      ).constraint,
    ).toBe('payouts_paid_check');
    expect(
      (await rejectionOf(db.update(payouts).set({ status: 'processing' }).where(where))).constraint,
    ).toBe('payouts_payment_ref_check');
  });
});

describe('fake_payout_records', () => {
  it('returns one record per idempotency key and only takes fake refs', async () => {
    const values = {
      ref: `fake-pmt-${newId()}`,
      kind: 'payment' as const,
      expertUserId: expertId,
      idempotencyKey: 'payment:abc:1',
      value: { status: 'processing' },
    };
    await db.insert(fakePayoutRecords).values(values);
    const again = await rejectionOf(
      db.insert(fakePayoutRecords).values({ ...values, ref: `fake-pmt-${newId()}` }),
    );
    expect(again.constraint).toBe('fake_payout_records_key_unique');
    const real = await rejectionOf(
      db.insert(fakePayoutRecords).values({ ...values, ref: 'P-12345', idempotencyKey: null }),
    );
    expect(real.constraint).toBe('fake_payout_records_ref_check');
  });
});
