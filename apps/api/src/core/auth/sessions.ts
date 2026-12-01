import { createHash, randomBytes } from 'node:crypto';
import { newId, sessions, users, type Db, type Tx, type UserRole } from '@aptura/db';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';

export const SESSION_SECONDS = 30 * 24 * 60 * 60;
/** Renewing on every request would be a database write per request. */
const RENEW_AFTER_MS = 60 * 60 * 1000;

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');
const expiry = () => sql`now() + make_interval(secs => ${SESSION_SECONDS})`;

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
  /** The 30 days just started again, so the cookie must be sent again too. */
  renewed: boolean;
}

/** The live session of an active user, or null. Renews it at most once an hour. */
export async function findSession(db: Db, token: string): Promise<ActiveSession | null> {
  const [row] = await db
    .select({
      id: sessions.id,
      lastSeenAt: sessions.lastSeenAt,
      userId: users.id,
      role: users.role,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.tokenHash, hashToken(token)),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, sql`now()`),
        eq(users.status, 'active'),
      ),
    );
  if (row === undefined) return null;
  const session = { id: row.id, user: { id: row.userId, role: row.role } };
  if (Date.now() - row.lastSeenAt.getTime() < RENEW_AFTER_MS) return { ...session, renewed: false };

  const renewed = await db
    .update(sessions)
    .set({ lastSeenAt: sql`now()`, expiresAt: expiry() })
    .where(and(eq(sessions.id, row.id), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });
  // Signed out between the two statements.
  return renewed.length === 0 ? null : { ...session, renewed: true };
}

/** Ends the session behind a token. Returns it, or null if it had already ended. */
export async function revokeSession(
  tx: Tx,
  token: string,
): Promise<{ id: string; userId: string } | null> {
  const [revoked] = await tx
    .update(sessions)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(sessions.tokenHash, hashToken(token)), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id, userId: sessions.userId });
  return revoked ?? null;
}
