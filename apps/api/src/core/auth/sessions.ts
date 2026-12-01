import { createHash, randomBytes } from 'node:crypto';
import { newId, sessions, users, type Db, type Tx, type UserRole } from '@aptura/db';
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { rethrowDatabaseError } from '../../errors.js';
import { checkRequestDeadline } from '../http/deadline.js';
import { retryableTransaction } from '../transaction.js';

export const SESSION_SECONDS = 30 * 24 * 60 * 60;
const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');
const expiry = () => sql`statement_timestamp() + make_interval(secs => ${SESSION_SECONDS})`;

/** Always a new random token. Only its hash is stored. */
export async function createSession(
  tx: Tx,
  session: { userId: string; ip: string | null; userAgent: string | null },
): Promise<{ id: string; token: string }> {
  const id = newId();
  const token = randomBytes(32).toString('base64url');
  await tx.insert(sessions).values({
    id,
    userId: session.userId,
    tokenHash: hashToken(token),
    expiresAt: expiry(),
    ip: session.ip,
    userAgent: session.userAgent?.slice(0, 512) ?? null,
  });
  return { id, token };
}

export interface ActiveSession {
  id: string;
  user: { id: string; role: UserRole };
  renewalDue: boolean;
}

/** Looks up the live session of an active user. */
export async function findSession(db: Db, token: string): Promise<ActiveSession | null> {
  const [row] = await db
    .select({
      id: sessions.id,
      renewalDue: sql<boolean>`${sessions.lastSeenAt} <= statement_timestamp() - interval '1 hour'`,
      userId: users.id,
      role: users.role,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.tokenHash, hashToken(token)),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, sql`clock_timestamp()`),
        eq(users.status, 'active'),
      ),
    );
  if (row === undefined) return null;
  return { id: row.id, user: { id: row.userId, role: row.role }, renewalDue: row.renewalDue };
}

/** Locks every existing user before touching any of their session rows. */
export async function lockSessionUsers(tx: Tx, ids: string[]) {
  if (ids.length === 0) return [];
  return tx
    .select({
      id: users.id,
      role: users.role,
      status: users.status,
      passwordHash: users.passwordHash,
      email: users.email,
      fullName: users.fullName,
    })
    .from(users)
    .where(inArray(users.id, ids))
    .orderBy(asc(users.id))
    .for('update');
}

/** Discover the owner even when the token has already been rotated or expired. */
export async function findPredecessor(tx: Tx, token: string | null) {
  if (token === null) return undefined;
  const [row] = await tx
    .select({
      id: sessions.id,
      userId: sessions.userId,
    })
    .from(sessions)
    .where(eq(sessions.tokenHash, hashToken(token)));
  return row;
}

export async function renewSession(
  db: Db,
  session: ActiveSession,
  deadline?: AbortSignal,
): Promise<boolean> {
  if (!session.renewalDue) return false;
  return retryableTransaction(db, async (tx) => {
    const [user] = await lockSessionUsers(tx, [session.user.id]);
    if (user?.status !== 'active' || user.role !== session.user.role) return false;
    const renewed = await tx
      .update(sessions)
      .set({ lastSeenAt: sql`statement_timestamp()`, expiresAt: expiry() })
      .where(
        and(
          eq(sessions.id, session.id),
          eq(sessions.userId, user.id),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, sql`clock_timestamp()`),
          sql`${sessions.lastSeenAt} <= statement_timestamp() - interval '1 hour'`,
        ),
      )
      .returning({ id: sessions.id });
    checkRequestDeadline(deadline);
    return renewed.length > 0;
  }).catch(rethrowDatabaseError);
}

export async function isUnexpiredSession(tx: Tx, id: string): Promise<boolean> {
  const rows = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, id), gt(sessions.expiresAt, sql`clock_timestamp()`)));
  return rows.length > 0;
}

/**
 * A stale cookie may be replaced once the earlier response has had time to
 * finish. Refresh the revocation fence so concurrent recovery also has one
 * winner. The predecessor is never made live again.
 */
export async function claimStaleSession(tx: Tx, id: string): Promise<boolean> {
  const rows = await tx
    .update(sessions)
    .set({ revokedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(sessions.id, id),
        gt(sessions.expiresAt, sql`clock_timestamp()`),
        sql`${sessions.revokedAt} <= clock_timestamp() - interval '30 seconds'`,
      ),
    )
    .returning({ id: sessions.id });
  return rows.length > 0;
}

/** Ends the session behind a token. Returns it, or null if it had already ended. */
export async function revokeSession(
  tx: Tx,
  id: string,
): Promise<{ id: string; userId: string } | null> {
  const [revoked] = await tx
    .update(sessions)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(sessions.id, id),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: sessions.id, userId: sessions.userId });
  return revoked ?? null;
}
