import type { UserRole } from '@aptura/db';
import { getTRPCErrorFromUnknown, initTRPC } from '@trpc/server';
import type { Context } from './context.js';
import { AppError } from './core/errors/app-error.js';
import { checkRequestDeadline } from './core/http/deadline.js';
import type { Site } from './core/http/site.js';
import { registeredRequestProcedure, runWithRequestId } from './core/request-context.js';
import { formatTrpcError, toTrpcError } from './errors.js';

const t = initTRPC.context<Context>().create({
  // Never adds stack traces, whatever NODE_ENV is.
  isDev: false,
  sse: { enabled: false },
  errorFormatter: ({ shape, error, ctx, path }) =>
    formatTrpcError({
      shape,
      error,
      requestId: ctx?.requestId,
      path: registeredRequestProcedure(path),
    }),
});

export const router = t.router;
export const createCallerFactory = t.createCallerFactory;

/** Anyone. Validate every input with zod: `.input(z.strictObject({ ... }))`. */
export const publicProcedure = t.procedure.use(async ({ ctx, next }) => {
  try {
    checkRequestDeadline(ctx.deadline);
  } catch (error) {
    throw toTrpcError(getTRPCErrorFromUnknown(error));
  }
  const result = await runWithRequestId(ctx.requestId, () => next());
  if (!result.ok) throw toTrpcError(result.error);
  await ctx.renewSession?.().catch(() => {
    // A mutation may have already committed. Keep its result available.
    ctx.log.warn('session activity write failed');
  });
  return result;
});

/** Throws unless the request came through `site`. */
export function requireSite(ctx: Pick<Context, 'site'>, site: Site): void {
  if (ctx.site !== site) {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'wrong_site',
      message: 'This is not available here.',
    });
  }
}

/** The signed-in user. Throws FORBIDDEN for a session that belongs on the other site. */
function requireUser(ctx: Context): NonNullable<Context['user']> {
  if (ctx.wrongSite) {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'wrong_site',
      message: 'This is not available here.',
    });
  }
  if (ctx.user === null) {
    throw new AppError({
      code: 'UNAUTHORIZED',
      reason: 'signed_out',
      message: 'Please sign in.',
    });
  }
  // Another account signed in after the page started this request. Going on
  // could save one person's work to another person's account. This runs before
  // input checks, limits and everything else the route does. Both apps always
  // send the header. It can only refuse a request, never allow one.
  if (ctx.pageAccountId !== undefined && ctx.pageAccountId !== ctx.user.id) {
    throw new AppError({
      code: 'CONFLICT',
      reason: 'session_changed',
      message: 'Your session changed. Please try again.',
    });
  }
  return ctx.user;
}

/** Any signed-in user, on their own site. */
export const signedInProcedure = publicProcedure.use(({ ctx, next }) => {
  const user = requireUser(ctx);
  requireSite(ctx, user.role);
  return next({ ctx: { user } });
});

const roleProcedure = <Role extends UserRole>(role: Role) =>
  publicProcedure.use(({ ctx, next }) => {
    const user = requireUser(ctx);
    if (user.role !== role) {
      throw new AppError({
        code: 'FORBIDDEN',
        reason: 'wrong_role',
        message: 'You do not have access to this.',
      });
    }
    requireSite(ctx, role);
    return next({ ctx: { user: { id: user.id, role } } });
  });

/** A signed-in expert, through the expert site. */
export const expertProcedure = roleProcedure('expert');

/** A signed-in ops user, through the ops site (in production, behind its IP allow-list). */
export const opsProcedure = roleProcedure('ops');
