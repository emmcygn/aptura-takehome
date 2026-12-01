import { newId, users, type Db, type Tx, type UserRole } from '@aptura/db';
import { eq } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError } from '../errors/app-error.js';
import { recordEvent } from '../events/record-event.js';
import { rateLimitNetwork, storableIp } from '../http/client-ip.js';
import type { Site } from '../http/site.js';
import { consumeRateLimit, resetRateLimit, type RateLimit } from '../rate-limit.js';
import { retryableTransaction } from '../transaction.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { createSession, revokeSession } from './sessions.js';

/** Per email and network. */
export const SIGN_IN_LIMIT: RateLimit = {
  name: 'auth.sign_in',
  limit: 10,
  windowSeconds: 15 * 60,
};

/** Per network, because sign-up has to say when an email is taken. */
export const SIGN_UP_LIMIT: RateLimit = {
  name: 'auth.sign_up',
  limit: 30,
  windowSeconds: 15 * 60,
};

export interface AccountUser {
  id: string;
  role: UserRole;
  email: string;
  fullName: string;
}

const accountColumns = {
  id: users.id,
  role: users.role,
  email: users.email,
  fullName: users.fullName,
};

/** Creates an expert account and signs it in. The database adds the expert's profile. */
export async function signUp(
  ctx: Context,
  input: { email: string; password: string; fullName: string },
): Promise<AccountUser> {
  await consumeRateLimit(ctx, SIGN_UP_LIMIT, [rateLimitNetwork(ctx.http.ip)]);
  const passwordHash = await hashPassword(input.password);

  const { user, token } = await retryableTransaction(ctx.db, async (tx) => {
    const created = await insertExpert(tx, { ...input, passwordHash });
    await recordEvent(tx, {
      actor: created,
      type: 'user.registered',
      subjectType: 'user',
      subjectId: created.id,
      expertId: created.id,
      payload: { role: created.role },
    });
    return { user: created, token: await startSession(tx, ctx, created) };
  });
  ctx.http.setToken(token);
  return user;
}

async function insertExpert(
  tx: Tx,
  account: { email: string; fullName: string; passwordHash: string },
): Promise<AccountUser> {
  const [created] = await tx
    .insert(users)
    .values({
      id: newId(),
      role: 'expert',
      email: account.email,
      fullName: account.fullName,
      passwordHash: account.passwordHash,
    })
    .returning(accountColumns);
  if (created === undefined) throw new Error('inserting the user returned no row');
  return created;
}

/**
 * Signs a user in to their own site. An unknown email, a wrong password, an
 * account that is not active and an account for the other site all fail in the
 * same way and take the same time.
 */
export async function signIn(
  ctx: Context,
  site: Site,
  input: { email: string; password: string },
): Promise<AccountUser> {
  const subject = [input.email.toLowerCase(), rateLimitNetwork(ctx.http.ip)];
  await consumeRateLimit(ctx, SIGN_IN_LIMIT, subject);

  const [found] = await ctx.db
    .select({ ...accountColumns, status: users.status, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.email, input.email));
  const passwordIsRight = await verifyPassword(found?.passwordHash, input.password);
  if (found === undefined || !passwordIsRight || found.status !== 'active' || found.role !== site) {
    throw new AppError({
      code: 'UNAUTHORIZED',
      reason: 'invalid_credentials',
      message: 'The email or password is incorrect.',
    });
  }

  const user: AccountUser = {
    id: found.id,
    role: found.role,
    email: found.email,
    fullName: found.fullName,
  };
  const token = await retryableTransaction(ctx.db, (tx) => startSession(tx, ctx, user));
  ctx.http.setToken(token);
  await resetRateLimit(ctx, SIGN_IN_LIMIT, subject);
  return user;
}

/** Replaces the browser's current session, if any, with a new one. */
async function startSession(
  tx: Tx,
  ctx: Context,
  user: { id: string; role: UserRole },
): Promise<string> {
  const session = await createSession(tx, {
    userId: user.id,
    ip: storableIp(ctx.http.ip),
    userAgent: ctx.http.userAgent,
  });
  if (ctx.http.token !== null) await endSession(tx, ctx.http.token);
  await recordEvent(tx, {
    actor: user,
    type: 'user.signed_in',
    subjectType: 'user',
    subjectId: user.id,
    expertId: user.role === 'expert' ? user.id : undefined,
    payload: { sessionId: session.id },
  });
  return session.token;
}

/** Ends the browser's session. Does nothing if it has already ended. */
export async function signOut(ctx: Context): Promise<void> {
  const { token } = ctx.http;
  if (token === null) return;
  await retryableTransaction(ctx.db, (tx) => endSession(tx, token));
  ctx.http.clearToken();
}

async function endSession(tx: Tx, token: string): Promise<void> {
  const revoked = await revokeSession(tx, token);
  if (revoked === null) return;
  const [user] = await tx
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(eq(users.id, revoked.userId));
  if (user === undefined) return;
  await recordEvent(tx, {
    actor: user,
    type: 'user.signed_out',
    subjectType: 'user',
    subjectId: user.id,
    expertId: user.role === 'expert' ? user.id : undefined,
    payload: { sessionId: revoked.id },
  });
}

export async function findAccount(db: Db, userId: string): Promise<AccountUser | null> {
  const [user] = await db.select(accountColumns).from(users).where(eq(users.id, userId));
  return user ?? null;
}
