import { PRIVACY_VERSIONS, TERMS_VERSIONS } from '@aptura/domain';
import { z } from 'zod';
import { publicProcedure, requireSite, router } from '../../trpc.js';
import { accountEmail, emailAddress } from './email.js';
import { findAccount, signIn, signOut, signUp } from './service.js';

/** The upper bound keeps one request from hashing megabytes. */
const MAX_PASSWORD = 200;

export const authRouter = router({
  /** Experts only, on the expert site. Also signs the new account in. */
  signUp: publicProcedure
    .input(
      z.strictObject({
        email: accountEmail,
        password: z.string().min(12).max(MAX_PASSWORD),
        fullName: z.string().trim().min(1).max(200),
        /** The wording the expert agreed to. The service refuses any but the current versions. */
        termsVersion: z.enum(TERMS_VERSIONS),
        privacyVersion: z.enum(PRIVACY_VERSIONS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      requireSite(ctx, 'expert');
      return { user: await signUp(ctx, input) };
    }),

  /** Signs in to the site the request came through; only that site's role can. */
  signIn: publicProcedure
    .input(z.strictObject({ email: emailAddress, password: z.string().min(1).max(MAX_PASSWORD) }))
    .mutation(async ({ ctx, input }) => ({ user: await signIn(ctx, input) })),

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
