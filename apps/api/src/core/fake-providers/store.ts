import { contracts, fakeProviderStates, type Db, type Tx } from '@aptura/db';
import type { FakeStateStore } from '@aptura/ports';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { retryableTransaction } from '../transaction.js';

const identityState = z.object({ expertId: z.uuid() });
const envelopeState = z.object({ contractId: z.uuid() });

/**
 * Fake identity and e-sign state, shared by every API and worker process.
 *
 * Each entry belongs to an expert: the one being checked, or the one the
 * contract is for. That decides who may open its page and what erasure
 * deletes, so an entry without an owner is refused. For e-sign this means the
 * `contracts` row must be committed before `createEnvelope` is called.
 */
export class PgFakeStateStore implements FakeStateStore {
  constructor(private readonly db: Db) {}

  async get(ref: string): Promise<unknown> {
    const [row] = await this.db
      .select({ value: fakeProviderStates.value })
      .from(fakeProviderStates)
      .where(eq(fakeProviderStates.ref, ref));
    return row?.value;
  }

  async set(ref: string, value: unknown): Promise<void> {
    await retryableTransaction(this.db, async (tx) => {
      const expertId = await findOwner(tx, value);
      await insertState(tx, { ref, expertId, value });
    });
  }

  /** Only ever updates, so a late answer cannot bring back an erased entry. */
  async replace(ref: string, expected: unknown, next: unknown): Promise<boolean> {
    const updated = await this.db
      .update(fakeProviderStates)
      .set({ value: next })
      .where(
        and(
          eq(fakeProviderStates.ref, ref),
          sql`${fakeProviderStates.value} = ${JSON.stringify(expected)}::text::jsonb`,
        ),
      )
      .returning({ ref: fakeProviderStates.ref });
    return updated.length > 0;
  }
}

async function insertState(
  tx: Tx,
  state: { ref: string; expertId: string; value: unknown },
): Promise<void> {
  await tx.insert(fakeProviderStates).values(state);
}

async function findOwner(tx: Tx, value: unknown): Promise<string> {
  const identity = identityState.safeParse(value);
  if (identity.success) return identity.data.expertId;

  const envelope = envelopeState.safeParse(value);
  if (envelope.success) {
    const [contract] = await tx
      .select({ expertId: contracts.expertId })
      .from(contracts)
      .where(eq(contracts.id, envelope.data.contractId));
    if (contract !== undefined) return contract.expertId;
  }
  throw new Error(
    'fake provider state needs an owner: commit the contract before creating its envelope',
  );
}

/** Whether `ref` exists and belongs to the expert. */
export async function ownsFakeState(db: Db, ref: string, expertId: string): Promise<boolean> {
  const [row] = await db
    .select({ ref: fakeProviderStates.ref })
    .from(fakeProviderStates)
    .where(and(eq(fakeProviderStates.ref, ref), eq(fakeProviderStates.expertId, expertId)));
  return row !== undefined;
}
