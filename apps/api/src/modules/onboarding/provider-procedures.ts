import { z } from 'zod';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { expertProcedure, opsProcedure } from '../../trpc.js';
import { refreshContract, startContract } from './contracts.js';
import { refreshIdentity, startIdentity } from './identity.js';
import {
  connectedOfferTerms,
  notFound,
  readExpertProof,
  readMyProof,
  readMyProofView,
  requestDeps,
} from './operations.js';

const WINDOW_SECONDS = 15 * 60;
const LIMITS = {
  start: { name: 'onboarding.start', limit: 20, windowSeconds: WINDOW_SECONDS },
  refresh: { name: 'onboarding.refresh', limit: 120, windowSeconds: WINDOW_SECONDS },
} satisfies Record<string, RateLimit>;

const accountChanged = () =>
  new AppError({
    code: 'CONFLICT',
    reason: 'account_changed',
    message: 'You’re signed in to a different account. Reload the page.',
  });

/**
 * The page says whose account it was showing when it sent this. The browser's
 * cookie can change before the request leaves, so a request meant for one
 * account could otherwise act on another. This runs after the session, role
 * and site checks, and before any of the route's own work or limits. Session
 * renewal is separate.
 *
 * The ID never gives access or chooses whose data is used. Every route still
 * uses `ctx.user.id` and makes all its own checks.
 */
const ownAccountProcedure = expertProcedure
  .input(z.strictObject({ expectedExpertId: z.uuid().toLowerCase() }))
  .use(({ ctx, input, next }) => {
    if (input.expectedExpertId !== ctx.user.id) throw accountChanged();
    return next();
  });

/** A definite refusal, not a provider failure, so it isn't logged as an error. */
const signingUnavailable = () =>
  new AppError({
    code: 'PRECONDITION_FAILED',
    reason: 'signing_unavailable',
    message: 'Signing isn’t available right now.',
  });

/** Logs a provider failure. The logger only keeps error names and safe codes. */
async function logged<T>(ctx: Context, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof AppError && error.reason === 'provider_unavailable') {
      ctx.log.error({ err: error }, 'provider work failed');
    }
    throw error;
  }
}

/** Identity checks and signing. Download a signed contract with `files.viewContractPdf`. */
export const providerProcedures = {
  /** Where the expert is with each kind of proof, and what they can do next. */
  myProof: ownAccountProcedure.query(({ ctx }) =>
    readMyProof(ctx.db, ctx.user.id, {
      signingAvailable: connectedOfferTerms(ctx.seams) !== null,
    }).catch(rethrowDatabaseError),
  ),

  /** Safe to repeat. Send the expert to `url`. */
  startIdentity: ownAccountProcedure.mutation(async ({ ctx }) => {
    await consumeRateLimit(ctx, LIMITS.start, [ctx.user.id, 'identity']);
    return logged(ctx, startIdentity(requestDeps(ctx, null), ctx.user.id));
  }),

  /** Call this when the expert comes back. Only the provider decides the result. */
  refreshIdentity: ownAccountProcedure.mutation(async ({ ctx }) => {
    await consumeRateLimit(ctx, LIMITS.refresh, [ctx.user.id, 'identity']);
    await logged(ctx, refreshIdentity(requestDeps(ctx, null), ctx.user.id));
    return readMyProofView(ctx.db, ctx.user.id, 'identity').catch(rethrowDatabaseError);
  }),

  /**
   * Safe to repeat. Send the expert to `url`. While signing is off, it refuses
   * straight after the account check, before anything else, including the rate
   * limit. Refresh still works.
   */
  startContract: ownAccountProcedure.mutation(async ({ ctx }) => {
    const readOfferTerms = connectedOfferTerms(ctx.seams);
    if (readOfferTerms === null) throw signingUnavailable();
    await consumeRateLimit(ctx, LIMITS.start, [ctx.user.id, 'contract']);
    return logged(ctx, startContract(requestDeps(ctx, readOfferTerms), ctx.user.id));
  }),

  /** Call this when the expert comes back. Only the provider decides the result. */
  refreshContract: ownAccountProcedure.mutation(async ({ ctx }) => {
    await consumeRateLimit(ctx, LIMITS.refresh, [ctx.user.id, 'contract']);
    const deps = requestDeps(ctx, connectedOfferTerms(ctx.seams));
    await logged(ctx, refreshContract(deps, ctx.user.id));
    return readMyProofView(ctx.db, ctx.user.id, 'contract').catch(rethrowDatabaseError);
  }),

  /** Off: it refuses everyone before it reads or saves anything. */
  downloadAgreement: expertProcedure
    .input(z.strictObject({ source: z.enum(['offer', 'consent']), id: z.uuid().toLowerCase() }))
    .mutation((): never => {
      throw notFound();
    }),

  expertProof: opsProcedure
    .input(z.strictObject({ expertId: z.uuid() }))
    .query(({ ctx, input }) => readExpertProof(ctx.db, input.expertId).catch(rethrowDatabaseError)),

  /** Off: it refuses everyone before it reads or saves anything. */
  reopenOperation: opsProcedure
    .input(z.strictObject({ operationId: z.uuid(), reason: z.string().trim().min(10).max(1_000) }))
    .mutation((): never => {
      throw notFound();
    }),
};
