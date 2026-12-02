import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Env } from '@aptura/config';
import { assertFakeAllowed } from './fake-environment.js';
import { isRecord, safeReturnUrl } from './fake-state.js';
import {
  PayoutRequestError,
  type PayoutFailureCode,
  type PayoutInvoiceLine,
  type PayoutMethodSummary,
  type PayoutPayment,
  type PayoutPort,
  type PayoutRecipient,
} from '../payouts.js';

export type FakePayoutKind = 'recipient' | 'invoice' | 'payment';

/** One object in the fake provider's own database. */
export interface FakePayoutEntry {
  ref: string;
  kind: FakePayoutKind;
  expertId: string;
  idempotencyKey: string | null;
  value: Record<string, unknown>;
}

/** Where the fake provider keeps its objects: memory in tests, Postgres in the app. */
export interface FakePayoutStore {
  /** Saves once. With a key already used, returns the entry saved for that key. */
  create(entry: FakePayoutEntry): Promise<FakePayoutEntry>;
  get(ref: string): Promise<FakePayoutEntry | undefined>;
  /** Saves `next` only if the value is still `expected`. */
  replace(
    ref: string,
    expected: Record<string, unknown>,
    next: Record<string, unknown>,
  ): Promise<boolean>;
}

export class MemoryFakePayoutStore implements FakePayoutStore {
  private readonly entries = new Map<string, FakePayoutEntry>();
  private readonly keys = new Map<string, string>();

  create(entry: FakePayoutEntry): Promise<FakePayoutEntry> {
    const existing =
      entry.idempotencyKey === null ? undefined : this.keys.get(entry.idempotencyKey);
    if (existing !== undefined) return this.get(existing) as Promise<FakePayoutEntry>;
    if (!this.entries.has(entry.ref)) {
      this.entries.set(entry.ref, structuredClone(entry));
      if (entry.idempotencyKey !== null) this.keys.set(entry.idempotencyKey, entry.ref);
    }
    return this.get(entry.ref) as Promise<FakePayoutEntry>;
  }

  get(ref: string): Promise<FakePayoutEntry | undefined> {
    return Promise.resolve(structuredClone(this.entries.get(ref)));
  }

  replace(ref: string, expected: Record<string, unknown>, next: Record<string, unknown>) {
    const current = this.entries.get(ref);
    if (current === undefined || !isDeepStrictEqual(current.value, expected)) {
      return Promise.resolve(false);
    }
    this.entries.set(ref, { ...current, value: structuredClone(next) });
    return Promise.resolve(true);
  }
}

/** Account holder names containing this word make the bank send the payment back. */
export const FAKE_RETURNED_HOLDER = /return/i;

type StoredMethod = PayoutMethodSummary & { simulate: 'returned' | null };

/**
 * A Trolley-shaped payout provider with no real money and no sign-up. The
 * hosted page lives in the expert app at `/fake/payouts/:ref`; it calls
 * `addPayoutMethod`, which keeps the country, currency and last two digits
 * and throws the rest away. A payment stays `processing` for `settleMs`, then
 * reads `paid`, or `returned` when the account holder's name contains "return".
 */
export class FakePayouts implements PayoutPort {
  readonly provider = 'fake' as const;
  private readonly expertAppUrl: string;
  private readonly store: FakePayoutStore;
  private readonly settleMs: number;
  private readonly env: Pick<Env, 'NODE_ENV'>;
  private readonly now: () => number;

  constructor(opts: {
    env: Pick<Env, 'NODE_ENV'>;
    expertAppUrl: string;
    store?: FakePayoutStore;
    settleMs?: number;
    now?: () => number;
  }) {
    assertFakeAllowed(opts.env);
    this.env = opts.env;
    this.expertAppUrl = opts.expertAppUrl.replace(/\/+$/, '');
    this.store = opts.store ?? new MemoryFakePayoutStore();
    this.settleMs = opts.settleMs ?? 5_000;
    this.now = opts.now ?? Date.now;
  }

  async createRecipient(a: {
    expertId: string;
    referenceId: string;
    idempotencyKey: string;
  }): Promise<{ recipientRef: string }> {
    assertFakeAllowed(this.env);
    const saved = await this.store.create({
      ref: `fake-rcp-${randomUUID()}`,
      kind: 'recipient',
      expertId: a.expertId,
      idempotencyKey: a.idempotencyKey,
      value: { referenceId: a.referenceId, payoutMethod: null },
    });
    if (saved.kind !== 'recipient' || saved.value.referenceId !== a.referenceId) {
      throw new PayoutRequestError('idempotency_key_reused');
    }
    return { recipientRef: saved.ref };
  }

  async recipientOnboardingUrl(a: { recipientRef: string; returnUrl: string }): Promise<string> {
    await Promise.resolve();
    assertFakeAllowed(this.env);
    const returnUrl = safeReturnUrl(a.returnUrl, this.expertAppUrl);
    return `${this.expertAppUrl}/fake/payouts/${a.recipientRef}?return=${encodeURIComponent(returnUrl)}`;
  }

  async getRecipient(recipientRef: string): Promise<PayoutRecipient | undefined> {
    assertFakeAllowed(this.env);
    const entry = await this.store.get(recipientRef);
    if (entry?.kind !== 'recipient') return undefined;
    const method = readMethod(entry.value.payoutMethod);
    return {
      recipientRef,
      status: method === null ? 'incomplete' : 'active',
      payoutMethod:
        method === null
          ? null
          : { country: method.country, currency: method.currency, last2: method.last2 },
    };
  }

  /** Whose recipient this is; the hosted page checks it before showing anything. */
  async recipientOwner(recipientRef: string): Promise<string | undefined> {
    assertFakeAllowed(this.env);
    const entry = await this.store.get(recipientRef);
    return entry?.kind === 'recipient' ? entry.expertId : undefined;
  }

  /**
   * What the hosted page submits. The holder name only picks the simulated
   * outcome; it is not saved. Only the last two digits of the account arrive.
   */
  async addPayoutMethod(
    recipientRef: string,
    input: { country: string; currency: string; accountHolder: string; last2: string },
  ): Promise<PayoutRecipient> {
    assertFakeAllowed(this.env);
    if (
      !/^[A-Z]{2}$/.test(input.country) ||
      !/^[A-Z]{3}$/.test(input.currency) ||
      !/^[0-9]{2}$/.test(input.last2)
    ) {
      throw new PayoutRequestError('provider_rejected');
    }
    const method: StoredMethod = {
      country: input.country,
      currency: input.currency,
      last2: input.last2,
      simulate: FAKE_RETURNED_HOLDER.test(input.accountHolder) ? 'returned' : null,
    };
    for (let tries = 0; tries < 5; tries += 1) {
      const entry = await this.store.get(recipientRef);
      if (entry?.kind !== 'recipient') throw new PayoutRequestError('not_found');
      if (
        await this.store.replace(recipientRef, entry.value, {
          ...entry.value,
          payoutMethod: method,
        })
      ) {
        return (await this.getRecipient(recipientRef)) as PayoutRecipient;
      }
    }
    throw new PayoutRequestError('provider_rejected');
  }

  async createInvoice(a: {
    recipientRef: string;
    invoiceNumber: string;
    currency: string;
    lines: readonly PayoutInvoiceLine[];
    idempotencyKey: string;
  }): Promise<{ invoiceRef: string }> {
    assertFakeAllowed(this.env);
    const recipient = await this.store.get(a.recipientRef);
    if (recipient?.kind !== 'recipient') throw new PayoutRequestError('not_found');
    const totalMinor = a.lines.reduce((sum, line) => sum + line.amountMinor, 0);
    const saved = await this.store.create({
      ref: `fake-inv-${randomUUID()}`,
      kind: 'invoice',
      expertId: recipient.expertId,
      idempotencyKey: a.idempotencyKey,
      value: {
        recipientRef: a.recipientRef,
        invoiceNumber: a.invoiceNumber,
        currency: a.currency,
        totalMinor,
        paidBy: null,
      },
    });
    if (
      saved.kind !== 'invoice' ||
      saved.value.invoiceNumber !== a.invoiceNumber ||
      saved.value.totalMinor !== totalMinor
    ) {
      throw new PayoutRequestError('idempotency_key_reused');
    }
    return { invoiceRef: saved.ref };
  }

  async payInvoice(a: {
    invoiceRef: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
  }): Promise<PayoutPayment> {
    assertFakeAllowed(this.env);
    for (let tries = 0; tries < 5; tries += 1) {
      const invoice = await this.store.get(a.invoiceRef);
      if (invoice?.kind !== 'invoice') throw new PayoutRequestError('not_found');
      if (invoice.value.totalMinor !== a.amountMinor || invoice.value.currency !== a.currency) {
        throw new PayoutRequestError('provider_rejected');
      }
      // An invoice is paid at most once. A later payment is allowed only after
      // the bank returned (or the provider failed) the earlier one.
      const paidBy = invoice.value.paidBy;
      if (typeof paidBy === 'string') {
        const earlier = await this.getPayment(paidBy);
        if (
          earlier !== undefined &&
          (earlier.status === 'processing' || earlier.status === 'paid')
        ) {
          return earlier;
        }
      }
      const recipient = await this.store.get(String(invoice.value.recipientRef));
      const method = readMethod(recipient?.value.payoutMethod);
      const ref = `fake-pmt-${randomUUID()}`;
      const saved = await this.store.create({
        ref,
        kind: 'payment',
        expertId: invoice.expertId,
        idempotencyKey: a.idempotencyKey,
        value: {
          invoiceRef: a.invoiceRef,
          amountMinor: a.amountMinor,
          currency: a.currency,
          outcome:
            method === null ? 'failed' : method.simulate === 'returned' ? 'returned' : 'paid',
          settlesAt: this.now() + this.settleMs,
        },
      });
      if (saved.kind !== 'payment' || saved.value.invoiceRef !== a.invoiceRef) {
        throw new PayoutRequestError('idempotency_key_reused');
      }
      if (saved.ref !== ref) return (await this.getPayment(saved.ref)) as PayoutPayment;
      if (
        await this.store.replace(a.invoiceRef, invoice.value, { ...invoice.value, paidBy: ref })
      ) {
        return (await this.getPayment(ref)) as PayoutPayment;
      }
      // Another payment won the invoice. This one never moves money.
      await this.store.replace(ref, saved.value, {
        ...saved.value,
        outcome: 'failed',
        superseded: true,
      });
    }
    throw new PayoutRequestError('provider_rejected');
  }

  async getPayment(paymentRef: string): Promise<PayoutPayment | undefined> {
    assertFakeAllowed(this.env);
    const entry = await this.store.get(paymentRef);
    if (entry?.kind !== 'payment') return undefined;
    const outcome = entry.value.outcome;
    if (outcome === 'failed') {
      return { paymentRef, status: 'failed', failureCode: 'recipient_incomplete' };
    }
    if (this.now() < Number(entry.value.settlesAt)) return { paymentRef, status: 'processing' };
    if (outcome === 'returned') {
      const failureCode: PayoutFailureCode = 'account_returned';
      return { paymentRef, status: 'returned', failureCode };
    }
    return { paymentRef, status: 'paid' };
  }
}

function readMethod(value: unknown): StoredMethod | null {
  if (
    !isRecord(value) ||
    typeof value.country !== 'string' ||
    typeof value.currency !== 'string' ||
    typeof value.last2 !== 'string'
  ) {
    return null;
  }
  return {
    country: value.country,
    currency: value.currency,
    last2: value.last2,
    simulate: value.simulate === 'returned' ? 'returned' : null,
  };
}
