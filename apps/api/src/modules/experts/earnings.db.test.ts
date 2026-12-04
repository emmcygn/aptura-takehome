import { expertInvoices, payouts, projectAssignments, type PayoutStatus } from '@aptura/db';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeProject } from '../../../../../packages/db/src/testing/fixtures.js';
import { insertAccount } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { readMyEarnings } from './earnings.js';

const database = useTestDatabase();
let expertId: string;

beforeAll(async () => {
  const ops = await insertAccount(database.db, 'ops');
  const expert = await insertAccount(database.db, 'expert');
  expertId = expert.id;
  const project = await makeProject(database.db, ops.id);
  const [assignment] = await database.db
    .insert(projectAssignments)
    .values({ projectId: project.id, expertId, assignedBy: ops.id })
    .returning();
  if (assignment === undefined) throw new Error('assignment was not inserted');

  const cases: { status: PayoutStatus; minor: number; paid: boolean }[] = [
    { status: 'paid', minor: 166_500, paid: true },
    { status: 'processing', minor: 72_000, paid: false },
    { status: 'returned', minor: 36_000, paid: false },
    { status: 'failed', minor: 45_000, paid: false },
  ];
  for (const [index, row] of cases.entries()) {
    const seq = index + 1;
    const [invoice] = await database.db
      .insert(expertInvoices)
      .values({
        number: `APT-SB-2026-${String(seq).padStart(4, '0')}`,
        year: 2026,
        seq,
        expertUserId: expertId,
        assignmentId: assignment.id,
        workRef: `earnings_${seq}`,
        lineItems: [
          {
            description: 'Test work',
            quantity: 1,
            unit: 'task',
            unitAmountMinor: row.minor,
            amountMinor: row.minor,
          },
        ],
        totalMinor: row.minor,
        currency: 'GBP',
        status: row.paid ? 'paid' : 'issued',
        paidAt: row.paid ? new Date('2026-12-01T12:00:00Z') : null,
        createdBy: ops.id,
      })
      .returning();
    if (invoice === undefined) throw new Error('invoice was not inserted');
    await database.db.insert(payouts).values({
      invoiceId: invoice.id,
      expertUserId: expertId,
      providerPaymentRef:
        row.status === 'failed' ? null : `payment_${String(seq).padStart(2, '0')}`,
      status: row.status,
      failureCode: ['returned', 'failed'].includes(row.status) ? 'bank_rejected' : null,
      amountMinor: row.minor,
      currency: 'GBP',
      paidAt: row.paid ? new Date('2026-12-01T12:00:00Z') : null,
    });
  }
});

describe('expert earnings payout states', () => {
  it('counts each paid invoice once and separates processing from failed money', async () => {
    const result = await readMyEarnings(database.db, expertId);

    expect(result.earned).toEqual([{ currency: 'GBP', minor: 166_500 }]);
    expect(result.onTheWay).toEqual([{ currency: 'GBP', minor: 72_000 }]);
    expect(result.needsAttention).toEqual([{ currency: 'GBP', minor: 81_000 }]);
  });
});
