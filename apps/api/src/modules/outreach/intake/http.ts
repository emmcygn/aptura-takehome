import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../../../deps.js';
import { MAX_BODY_BYTES } from './envelope.js';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER } from './signature.js';
import { handleSignedBatch } from './transport.js';

const header = (value: string | string[] | undefined) =>
  typeof value === 'string' ? value : undefined;

/**
 * The signed HTTP entry point for servers (partner webhooks, sourcing agents).
 * It keeps the raw body, because the signature covers the exact bytes, and
 * never reads the session cookie.
 */
export function registerIntakeRoutes(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'db' | 'env' | 'log'>,
) {
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: MAX_BODY_BYTES },
      (_req, body, done) => {
        done(null, body);
      },
    );
    scope.post(
      '/api/intake/v1/:source',
      { config: { calledByServers: true }, bodyLimit: MAX_BODY_BYTES },
      async (req, reply) => {
        const { source } = req.params as { source: string };
        const reply_ = await handleSignedBatch(deps, {
          source,
          body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
          timestamp: header(req.headers[TIMESTAMP_HEADER]),
          signature: header(req.headers[SIGNATURE_HEADER]),
        });
        const summary =
          reply_.status === 202
            ? (reply_.body as { summary: Record<string, number> }).summary
            : undefined;
        // Counts and the status only: never the body.
        deps.log.info({ requestId: req.id, status: reply_.status, summary }, 'intake batch');
        return reply.code(reply_.status).send(reply_.body);
      },
    );
  });
}
