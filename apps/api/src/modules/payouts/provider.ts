import type { Env } from '@aptura/config';
import { fakePayoutRecords, type Db } from '@aptura/db';
import {
  FakePayouts,
  type FakePayoutEntry,
  type FakePayoutStore,
  type PayoutPort,
} from '@aptura/ports';
import { and, eq, sql } from 'drizzle-orm';
import { runAsDemo } from '../../core/demo.js';

/**
 * The fake provider's own database, in `fake_payout_records`. A real adapter
 * (Trolley, Stripe Connect) has no store: the provider keeps its own objects.
 */
export class PgFakePayoutStore implements FakePayoutStore {
  constructor(private readonly db: Db) {}

  async create(entry: FakePayoutEntry): Promise<FakePayoutEntry> {
    await this.db
      .insert(fakePayoutRecords)
      .values({
        ref: entry.ref,
        kind: entry.kind,
        expertUserId: entry.expertId,
        idempotencyKey: entry.idempotencyKey,
        value: entry.value,
      })
      .onConflictDoNothing();
    const [saved] = await this.db
      .select()
      .from(fakePayoutRecords)
      .where(
        entry.idempotencyKey === null
          ? eq(fakePayoutRecords.ref, entry.ref)
          : eq(fakePayoutRecords.idempotencyKey, entry.idempotencyKey),
      );
    if (saved === undefined) throw new Error('fake payout record was not saved');
    return toEntry(saved);
  }

  async get(ref: string): Promise<FakePayoutEntry | undefined> {
    const [row] = await this.db
      .select()
      .from(fakePayoutRecords)
      .where(eq(fakePayoutRecords.ref, ref));
    return row === undefined ? undefined : toEntry(row);
  }

  async replace(
    ref: string,
    expected: Record<string, unknown>,
    next: Record<string, unknown>,
  ): Promise<boolean> {
    const updated = await this.db
      .update(fakePayoutRecords)
      .set({ value: next })
      .where(
        and(
          eq(fakePayoutRecords.ref, ref),
          sql`${fakePayoutRecords.value} = ${JSON.stringify(expected)}::jsonb`,
        ),
      )
      .returning({ ref: fakePayoutRecords.ref });
    return updated.length === 1;
  }
}

function toEntry(row: typeof fakePayoutRecords.$inferSelect): FakePayoutEntry {
  if (row.kind === 'account') throw new Error('unexpected fake payout record');
  return {
    ref: row.ref,
    kind: row.kind,
    expertId: row.expertUserId,
    idempotencyKey: row.idempotencyKey,
    value: row.value as Record<string, unknown>,
  };
}

let settleMs = 5_000;

/** Tests make the fake bank settle at once. */
export function setFakeSettleMs(ms: number): void {
  settleMs = ms;
}

const cache = new WeakMap<Db, { settleMs: number; port: FakePayouts }>();

/**
 * The payout provider. Only the fake exists in this version; docs/payouts.md
 * shows where a `PAYOUT_PROVIDER=trolley` adapter would be chosen instead.
 */
export function payoutProvider(deps: { db: Db; env: Env }): PayoutPort & Partial<FakePayouts> {
  return fakeProvider(deps);
}

/** The fake's extra methods, for its hosted practice page. */
export function fakeProvider(deps: { db: Db; env: Env }): FakePayouts {
  const cached = cache.get(deps.db);
  if (cached !== undefined && cached.settleMs === settleMs) return cached.port;
  const port = asDemo(
    deps.env,
    runAsDemo(
      deps.env,
      () =>
        new FakePayouts({
          env: deps.env,
          expertAppUrl: deps.env.EXPERT_APP_URL,
          store: new PgFakePayoutStore(deps.db),
          settleMs,
        }),
    ),
  );
  cache.set(deps.db, { settleMs, port });
  return port;
}

/**
 * The other fakes come through the ports container, which runs every call
 * inside the checked demo. This one is built here, so it does the same: on the
 * approved AWS demo each call runs as demo work; in real production the check
 * still refuses, as before.
 */
function asDemo(env: Env, port: FakePayouts): FakePayouts {
  return new Proxy(port, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown =>
        runAsDemo(env, () => Reflect.apply(value, target, args));
    },
  });
}
