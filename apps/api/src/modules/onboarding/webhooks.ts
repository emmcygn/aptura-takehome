import { isWebhookReceiver } from '@aptura/ports';
import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../../deps.js';

/** Connect and Stripe events are small JSON documents. */
const MAX_WEBHOOK_BYTES = 256 * 1024;

const ROUTES = [
  { path: '/api/webhooks/docusign', port: 'esign' },
  { path: '/api/webhooks/stripe-identity', port: 'identity' },
] as const;

/**
 * Signed provider webhooks for the DocuSign and Stripe Identity sandboxes. Like the
 * intake routes they keep the raw body, because each signature covers the
 * exact bytes, and never read the session cookie. Each adapter checks the
 * signature and replay window and handles repeats. With the fake selected
 * (or the keys missing) there is nothing to receive, so the route answers 404.
 */
export function registerProviderWebhookRoutes(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'ports' | 'log'>,
) {
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: MAX_WEBHOOK_BYTES },
      (_req, body, done) => {
        done(null, body);
      },
    );
    const options = { config: { calledByServers: true }, bodyLimit: MAX_WEBHOOK_BYTES };
    for (const { path, port } of ROUTES) {
      scope.post(path, options, async (req, reply) => {
        const receiver = deps.ports[port];
        if (!isWebhookReceiver(receiver)) {
          return reply.code(404).send({ error: { reason: 'not_found', requestId: req.id } });
        }
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const result = await receiver.receiveWebhook(body, req.headers);
        // The outcome only: never the body, headers or signature.
        deps.log.info(
          {
            requestId: req.id,
            provider: port,
            ok: result.ok,
            ...(result.ok ? { duplicate: result.duplicate } : { reason: result.reason }),
          },
          'provider webhook',
        );
        if (result.ok) return reply.code(200).send({ ok: true });
        const status = result.reason === 'bad_signature' ? 401 : 400;
        return reply.code(status).send({ error: { reason: result.reason, requestId: req.id } });
      });
    }
  });
}
