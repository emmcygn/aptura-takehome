import { sql } from 'drizzle-orm';
import type { Db, Tx } from './client.js';
import { assertTransaction } from './expert-lock.js';

export type RecoveryLease = Readonly<{ name: string; token: string }>;

export function validRecoveryHookName(name: string): boolean {
  return (
    typeof name === 'string' &&
    name.length <= 64 &&
    /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(name)
  );
}

function leaseDuration(durationMs: number) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > 300_000) {
    throw new RangeError('Invalid recovery lease duration');
  }
  return sql`make_interval(secs => ${durationMs}::double precision / 1000)`;
}

export async function acquireRecoveryLease(
  db: Db,
  name: string,
  durationMs: number,
): Promise<RecoveryLease | null> {
  if (!validRecoveryHookName(name)) throw new Error('Invalid recovery hook name');
  const duration = leaseDuration(durationMs);
  const [row] = await db.execute<RecoveryLease>(sql`
    INSERT INTO public.recovery_leases AS lease (name, token, expires_at)
    VALUES (${name}, gen_random_uuid(), clock_timestamp() + ${duration})
    ON CONFLICT (name) DO UPDATE
    SET token = EXCLUDED.token, expires_at = clock_timestamp() + ${duration}
    WHERE lease.expires_at <= clock_timestamp()
    RETURNING name, token
  `);
  return row ?? null;
}

// Match and lock the token first. Evaluate the clock after any row-lock wait.
function lockLease({ name, token }: RecoveryLease) {
  return sql`SELECT name, expires_at FROM public.recovery_leases
    WHERE name = ${name} AND token = ${token}::uuid FOR UPDATE`;
}

export async function renewRecoveryLease(db: Db, lease: RecoveryLease, durationMs: number) {
  const [row] = await db.execute(sql`
    WITH held AS MATERIALIZED (${lockLease(lease)})
    UPDATE public.recovery_leases AS lease
    SET expires_at = clock_timestamp() + ${leaseDuration(durationMs)}
    FROM held WHERE lease.name = held.name AND held.expires_at > clock_timestamp()
    RETURNING lease.name
  `);
  return row !== undefined;
}

/** True only if this token still owned a live lease when it was removed. */
export async function releaseRecoveryLease(db: Db, lease: RecoveryLease): Promise<boolean> {
  const [row] = await db.execute(sql`
    WITH held AS MATERIALIZED (${lockLease(lease)})
    DELETE FROM public.recovery_leases AS lease
    USING held WHERE lease.name = held.name AND held.expires_at > clock_timestamp()
    RETURNING lease.name
  `);
  return row !== undefined;
}

export class RecoveryLeaseLostError extends Error {
  constructor() {
    super('Recovery lease lost');
    this.name = 'RecoveryLeaseLostError';
  }
}

/** Final statement of a write transaction, after user and domain locks. */
export async function assertRecoveryLease(tx: Tx, lease: RecoveryLease): Promise<void> {
  assertTransaction(tx);
  const [row] = await tx.execute(sql`
    WITH held AS MATERIALIZED (${lockLease(lease)})
    SELECT name FROM held WHERE expires_at > clock_timestamp()
  `);
  if (row === undefined) throw new RecoveryLeaseLostError();
}
