import {
  lockExpertForPersonalData,
  newId,
  users,
  type Db,
  type Tx,
  type UserRole,
} from '@aptura/db';
import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from '@aptura/domain';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Context } from '../../context.js';
import { rethrowDatabaseError } from '../../errors.js';
import { AppError } from '../errors/app-error.js';
import { recordEvent } from '../events/record-event.js';
import { rateLimitNetwork, storableIp } from '../http/client-ip.js';
import { checkRequestDeadline } from '../http/deadline.js';
import type { Site } from '../http/site.js';
import { consumeRateLimit, resetRateLimit, type RateLimit } from '../rate-limit.js';
import { retryableTransaction } from '../transaction.js';
import { accountEmail } from './email.js';
import { hashPassword, verifyPassword, withPasswordSlot } from './passwords.js';
import {
  claimStaleSession,
  createSession,
  findPredecessor,
  isUnexpiredSession,
  lockSessionUsers,
  revokeSession,
} from './sessions.js';

/** Per email and network. */
export const SIGN_IN_LIMIT: RateLimit = {
  name: 'auth.sign_in',
  limit: 10,
  windowSeconds: 15 * 60,
};

const SIGN_IN_NETWORK_LIMIT: RateLimit = {
  name: 'auth.sign_in.network',
  limit: 60,
  windowSeconds: 15 * 60,
};
// Together the two sites admit at most 1,000 checks per minute across replicas.
const SIGN_IN_SITE_LIMITS: Record<Site, RateLimit> = {
  expert: { name: 'auth.sign_in.global', limit: 800, windowSeconds: 60 },
  ops: { name: 'auth.sign_in.global', limit: 200, windowSeconds: 60 },
};

/**
 * Per-network abuse control. Sign-up intentionally returns email_taken until
 * account activation has an email-ownership verification step.
 */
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

const accountAddress = z.object({ email: accountEmail });

/** Creates an expert account and signs it in. The database adds the expert's profile. */
export async function signUp(
  ctx: Context,
  input: {
    email: string;
    password: string;
    fullName: string;
    termsVersion: string;
    privacyVersion: string;
  },
): Promise<AccountUser> {
  const { email } = accountAddress.parse(input);
  // The page may be an old one from before the wording changed: make the expert read the new one.
  if (
    input.termsVersion !== CURRENT_TERMS_VERSION ||
    input.privacyVersion !== CURRENT_PRIVACY_VERSION
  ) {
    throw new AppError({
      code: 'BAD_REQUEST',
      reason: 'legal_version_changed',
      message: 'Our terms or privacy notice changed. Reload the page and agree again.',
    });
  }
  const passwordHash = await withPasswordSlot(async () => {
    checkRequestDeadline(ctx.deadline);
    await consumeRateLimit(ctx, SIGN_UP_LIMIT, [rateLimitNetwork(ctx.http.ip)]);
    return hashPassword(input.password);
  }, ctx.deadline);

  checkRequestDeadline(ctx.deadline);
  const { user, token } = await retryableTransaction(ctx.db, async (tx) => {
    const predecessor = await findPredecessor(tx, ctx.http.token);
    const [owner] = await lockSessionUsers(
      tx,
      predecessor === undefined ? [] : [predecessor.userId],
    );
    if (predecessor !== undefined && owner?.role === ctx.site && owner.anonymizedAt === null) {
      await replacePredecessor(tx, predecessor.id, owner);
    }
    const created = await insertExpert(tx, { ...input, email, passwordHash });
    await lockExpertForPersonalData(tx, created.id);
    await recordEvent(tx, {
      actor: created,
      type: 'user.registered',
      subjectType: 'user',
      subjectId: created.id,
      expertId: created.id,
      payload: {
        role: created.role,
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
      },
    });
    const token = await startSession(tx, ctx, created);
    checkRequestDeadline(ctx.deadline);
    return { user: created, token };
  }).catch(rethrowDatabaseError);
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
  input: { email: string; password: string },
): Promise<AccountUser> {
  const { site } = ctx;
  if (site === null) {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'wrong_site',
      message: 'This is not available here.',
    });
  }
  const network = rateLimitNetwork(ctx.http.ip);
  const subject = [site, input.email.toLowerCase(), network];
  const found = await withPasswordSlot(
    async () => {
      checkRequestDeadline(ctx.deadline);
      await retryableTransaction(ctx.db, async (tx) => {
        const limitDeps = { db: tx, env: ctx.env };
        await consumeRateLimit(limitDeps, SIGN_IN_SITE_LIMITS[site], [site]);
        await consumeRateLimit(limitDeps, SIGN_IN_NETWORK_LIMIT, [site, network]);
        await consumeRateLimit(limitDeps, SIGN_IN_LIMIT, subject);
        checkRequestDeadline(ctx.deadline);
      }).catch(rethrowDatabaseError);

      const [account] = await ctx.db
        .select({ ...accountColumns, status: users.status, passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.email, input.email));
      checkRequestDeadline(ctx.deadline);
      const matches = await verifyPassword(account?.passwordHash, input.password, () => {
        ctx.log.warn('invalid stored password hash');
      });
      if (account === undefined || !matches || account.status !== 'active') {
        throw invalidCredentials();
      }
      // Only after the password checks out, so this never shows which emails exist.
      if (account.role !== site) throw otherAppAccount(account.role, ctx.env);
      return account;
    },
    ctx.deadline,
    site,
  );

  checkRequestDeadline(ctx.deadline);
  const { token, user } = await retryableTransaction(ctx.db, async (tx) => {
    const predecessor = await findPredecessor(tx, ctx.http.token);
    const locked = await lockSessionUsers(
      tx,
      predecessor === undefined ? [found.id] : [found.id, predecessor.userId],
    );
    const current = locked.find((row) => row.id === found.id);
    if (
      current?.status !== 'active' ||
      current.anonymizedAt !== null ||
      current.role !== site ||
      current.passwordHash !== found.passwordHash ||
      current.email !== found.email
    ) {
      throw invalidCredentials();
    }
    const owner = locked.find((row) => row.id === predecessor?.userId);
    if (predecessor !== undefined && owner?.role === site && owner.anonymizedAt === null) {
      await replacePredecessor(tx, predecessor.id, owner);
    }
    const user: AccountUser = {
      id: current.id,
      role: current.role,
      email: current.email,
      fullName: current.fullName,
    };
    const token = await startSession(tx, ctx, user);
    checkRequestDeadline(ctx.deadline);
    return { user, token };
  }).catch(rethrowDatabaseError);
  ctx.http.setToken(token);
  try {
    await resetRateLimit(ctx, SIGN_IN_LIMIT, subject);
  } catch (error) {
    ctx.log.warn({ err: error }, 'sign-in rate limit reset failed');
  }
  return user;
}

/**
 * The right password for an account that belongs to the other app. No session
 * starts; the person is told where to sign in instead.
 */
function otherAppAccount(
  role: UserRole,
  env: Pick<Context['env'], 'EXPERT_APP_URL' | 'OPS_APP_URL'>,
): AppError {
  return new AppError({
    code: 'FORBIDDEN',
    reason: 'other_app_account',
    message: `This is an ${role} account. Sign in at the ${role} app.`,
    link: new URL(role === 'ops' ? env.OPS_APP_URL : env.EXPERT_APP_URL).origin,
  });
}

function invalidCredentials(): AppError {
  return new AppError({
    code: 'UNAUTHORIZED',
    reason: 'invalid_credentials',
    message: 'The email or password is incorrect.',
  });
}

async function replacePredecessor(tx: Tx, id: string, owner: { id: string; role: UserRole }) {
  if (await endSession(tx, id, owner)) return;
  if (!(await claimStaleSession(tx, id)) && (await isUnexpiredSession(tx, id))) {
    throw new AppError({
      code: 'CONFLICT',
      reason: 'session_changed',
      message: 'Your session changed. Please try again.',
    });
  }
}

/** Creates a session after any prior session has been handled. */
async function startSession(
  tx: Tx,
  ctx: Context,
  user: { id: string; role: UserRole },
): Promise<string> {
  if (user.role === 'expert') await lockExpertForPersonalData(tx, user.id);
  const session = await createSession(tx, {
    userId: user.id,
    ip: storableIp(ctx.http.ip),
    userAgent: ctx.http.userAgent,
  });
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
  // An HTTP response cannot conditionally clear the cookie value it received.
  // Revocation is authoritative even if a sign-out response arrives late.
  await retryableTransaction(ctx.db, async (tx) => {
    const predecessor = await findPredecessor(tx, token);
    if (predecessor === undefined) return;
    const [owner] = await lockSessionUsers(tx, [predecessor.userId]);
    if (owner === undefined || owner.role !== ctx.site || owner.anonymizedAt !== null) return;
    await endSession(tx, predecessor.id, owner, true);
    checkRequestDeadline(ctx.deadline);
  }).catch(rethrowDatabaseError);
}

async function endSession(
  tx: Tx,
  id: string,
  user: { id: string; role: UserRole },
  explicitSignOut = false,
): Promise<boolean> {
  if (user.role === 'expert') await lockExpertForPersonalData(tx, user.id);
  const revoked = await revokeSession(tx, id, explicitSignOut);
  if (revoked === null) return false;
  await recordEvent(tx, {
    actor: user,
    type: 'user.signed_out',
    subjectType: 'user',
    subjectId: user.id,
    expertId: user.role === 'expert' ? user.id : undefined,
    payload: { sessionId: revoked.id },
  });
  return true;
}

export async function findAccount(db: Db, userId: string): Promise<AccountUser | null> {
  const [user] = await db.select(accountColumns).from(users).where(eq(users.id, userId));
  return user ?? null;
}
