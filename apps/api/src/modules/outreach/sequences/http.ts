import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../../../deps.js';
import { recordLinkOpen, sequencesOn } from './engine.js';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * The invite link in sequence emails: counts the first open of that email, then
 * sends the person on to sign-up with the same token. Registered only with
 * OUTREACH_SEQUENCES=on. Answers the same way for any token, so it can't be probed.
 */
export function registerSequenceRoutes(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'db' | 'env' | 'log'>,
): void {
  if (!sequencesOn(deps.env)) return;
  const signUp = `${deps.env.EXPERT_APP_URL.replace(/\/$/, '')}/sign-up`;
  app.get('/api/outreach/open/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    if (!TOKEN.test(token)) return reply.redirect(signUp, 302);
    try {
      await recordLinkOpen(deps.db, token);
    } catch (err) {
      // The person still gets to sign up; the funnel just misses one open.
      deps.log.warn({ err, requestId: req.id }, 'sequence link open not counted');
    }
    return reply.redirect(`${signUp}?invite=${token}`, 302);
  });
}
