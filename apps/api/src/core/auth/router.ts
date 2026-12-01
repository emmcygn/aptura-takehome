import { z } from 'zod';
import { publicProcedure, requireSite, router } from '../../trpc.js';
import { AppError } from '../errors/app-error.js';
import { findAccount, signIn, signOut, signUp } from './service.js';

const email = z.string().trim().max(254).pipe(z.email());
/** The upper bound keeps one request from hashing megabytes. */
const MAX_PASSWORD = 200;

export const authRouter = router({
  /** Experts only, on the expert site. Also signs the new account in. */
  signUp: publicProcedure
    .input(
      z.strictObject({
        email,
        password: z.string().min(12).max(MAX_PASSWORD),
        fullName: z.string().trim().min(1).max(200),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      requireSite(ctx, 'expert');
      return { user: await signUp(ctx, input) };
    }),

  /** Signs in to the site the request came through; only that site's role can. */
  signIn: publicProcedure
    .input(z.strictObject({ email, password: z.string().min(1).max(MAX_PASSWORD) }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.site === null) {
        throw new AppError({
          code: 'FORBIDDEN',
          reason: 'wrong_site',
          message: 'This is not available here.',
        });
      }
      return { user: await signIn(ctx, ctx.site, input) };
    }),

  /** Safe to call when already signed out. */
  signOut: publicProcedure.mutation(async ({ ctx }) => {
    await signOut(ctx);
    return { ok: true as const };
  }),

  /** The signed-in user, or null. */
  me: publicProcedure.query(async ({ ctx }) => ({
    user: ctx.user === null ? null : await findAccount(ctx.db, ctx.user.id),
  })),
});
