import { z } from 'zod';
import { rateLimitNetwork } from '../../core/http/client-ip.js';
import { unsubscribeFromTopic } from '../../core/email/topic-unsubscribe.js';
import { consumeRateLimit } from '../../core/rate-limit.js';
import { publicProcedure, router } from '../../trpc.js';

const UNSUBSCRIBE_LIMIT = { name: 'notifications.unsubscribe', limit: 20, windowSeconds: 15 * 60 };

/** Strand 3: notifications. */
export const notificationsRouter = router({
  /**
   * The unsubscribe link on expert emails with an optional topic (Bring back, project
   * invites). No sign-in needed. Same answer for any token.
   */
  unsubscribeTopic: publicProcedure
    .input(z.strictObject({ token: z.string().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, UNSUBSCRIBE_LIMIT, [rateLimitNetwork(ctx.http.ip)]);
      return unsubscribeFromTopic(ctx.db, ctx.env.SESSION_SECRET, input.token);
    }),
});
