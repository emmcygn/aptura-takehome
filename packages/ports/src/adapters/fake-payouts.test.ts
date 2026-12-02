import { describe, expect, it } from 'vitest';
import { FakePayouts, MemoryFakePayoutStore } from './fake-payouts.js';
import { PayoutRequestError } from '../payouts.js';

const APP = 'http://localhost:5173';

function make(opts: { settleMs?: number } = {}) {
  let now = 1_000_000;
  const provider = new FakePayouts({
    env: { NODE_ENV: 'test' },
    expertAppUrl: APP,
    store: new MemoryFakePayoutStore(),
    settleMs: opts.settleMs ?? 5_000,
    now: () => now,
  });
  return { provider, advance: (ms: number) => (now += ms) };
}

async function readyRecipient(provider: FakePayouts, holder = 'Practice Person') {
  const { recipientRef } = await provider.createRecipient({
    expertId: 'e1',
    referenceId: 'e1',
    idempotencyKey: 'recipient:e1',
  });
  await provider.addPayoutMethod(recipientRef, {
    country: 'GB',
    currency: 'GBP',
    accountHolder: holder,
    last2: '42',
  });
  const { invoiceRef } = await provider.createInvoice({
    recipientRef,
    invoiceNumber: 'APT-SB-2026-0001',
    currency: 'GBP',
    lines: [{ description: 'Made-up review', amountMinor: 12_000 }],
    idempotencyKey: 'invoice:i1',
  });
  return { recipientRef, invoiceRef };
}

describe('FakePayouts', () => {
  it('returns the same recipient for the same key and links to the hosted page', async () => {
    const { provider } = make();
    const first = await provider.createRecipient({
      expertId: 'e1',
      referenceId: 'e1',
      idempotencyKey: 'recipient:e1',
    });
    const again = await provider.createRecipient({
      expertId: 'e1',
      referenceId: 'e1',
      idempotencyKey: 'recipient:e1',
    });
    expect(again).toEqual(first);
    expect(first.recipientRef).toMatch(/^fake-rcp-/);
    await expect(
      provider.recipientOnboardingUrl({ recipientRef: first.recipientRef, returnUrl: `${APP}/x` }),
    ).resolves.toBe(
      `${APP}/fake/payouts/${first.recipientRef}?return=${encodeURIComponent(`${APP}/x`)}`,
    );
    await expect(
      provider.recipientOnboardingUrl({
        recipientRef: first.recipientRef,
        returnUrl: 'https://evil.test/',
      }),
    ).rejects.toThrow();
  });

  it('keeps only country, currency and the last two digits of a payout method', async () => {
    const { provider } = make();
    const { recipientRef } = await readyRecipient(provider);
    expect(await provider.getRecipient(recipientRef)).toEqual({
      recipientRef,
      status: 'active',
      payoutMethod: { country: 'GB', currency: 'GBP', last2: '42' },
    });
    await expect(
      provider.addPayoutMethod(recipientRef, {
        country: 'GB',
        currency: 'GBP',
        accountHolder: 'x',
        last2: '12345678',
      }),
    ).rejects.toBeInstanceOf(PayoutRequestError);
  });

  it('settles a payment as paid after the delay, and pays an invoice once', async () => {
    const { provider, advance } = make();
    const { invoiceRef } = await readyRecipient(provider);
    const pay = (key: string) =>
      provider.payInvoice({
        invoiceRef,
        amountMinor: 12_000,
        currency: 'GBP',
        idempotencyKey: key,
      });
    const first = await pay('payment:p1:1');
    expect(first.status).toBe('processing');
    expect(await pay('payment:p1:1')).toEqual(first);
    // A different key still can't pay the same invoice twice.
    expect((await pay('payment:p1:2')).paymentRef).toBe(first.paymentRef);
    advance(5_000);
    expect(await provider.getPayment(first.paymentRef)).toEqual({
      paymentRef: first.paymentRef,
      status: 'paid',
    });
  });

  it('returns a payment for the magic holder name, then allows one new payment', async () => {
    const { provider, advance } = make({ settleMs: 0 });
    const { recipientRef, invoiceRef } = await readyRecipient(provider, 'Return Test');
    const returned = await provider.payInvoice({
      invoiceRef,
      amountMinor: 12_000,
      currency: 'GBP',
      idempotencyKey: 'payment:p1:1',
    });
    expect(await provider.getPayment(returned.paymentRef)).toMatchObject({
      status: 'returned',
      failureCode: 'account_returned',
    });
    await provider.addPayoutMethod(recipientRef, {
      country: 'GB',
      currency: 'GBP',
      accountHolder: 'Practice Person',
      last2: '07',
    });
    const retried = await provider.payInvoice({
      invoiceRef,
      amountMinor: 12_000,
      currency: 'GBP',
      idempotencyKey: 'payment:p1:2',
    });
    advance(1);
    expect(retried.paymentRef).not.toBe(returned.paymentRef);
    expect((await provider.getPayment(retried.paymentRef))?.status).toBe('paid');
  });

  it('refuses a reused key with different inputs and a wrong amount', async () => {
    const { provider } = make();
    const { recipientRef, invoiceRef } = await readyRecipient(provider);
    await expect(
      provider.createInvoice({
        recipientRef,
        invoiceNumber: 'APT-SB-2026-0002',
        currency: 'GBP',
        lines: [{ description: 'x', amountMinor: 1 }],
        idempotencyKey: 'invoice:i1',
      }),
    ).rejects.toMatchObject({ reason: 'idempotency_key_reused' });
    await expect(
      provider.payInvoice({ invoiceRef, amountMinor: 1, currency: 'GBP', idempotencyKey: 'k' }),
    ).rejects.toMatchObject({ reason: 'provider_rejected' });
  });

  it('is refused in production', () => {
    expect(() => new FakePayouts({ env: { NODE_ENV: 'production' }, expertAppUrl: APP })).toThrow();
  });
});
