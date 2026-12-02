import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppDeps } from '../../../deps.js';
import { MAX_BODY_BYTES } from './envelope.js';
import { KEY_ID_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER } from './signature.js';
import { handleSignedBatch, handleSignedStatus, type HttpReply } from './transport.js';

const header = (value: string | string[] | undefined) =>
  typeof value === 'string' ? value : undefined;

const signedRequest = (req: FastifyRequest) => ({
  source: (req.params as { source: string }).source,
  body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
  keyId: header(req.headers[KEY_ID_HEADER]),
  timestamp: header(req.headers[TIMESTAMP_HEADER]),
  signature: header(req.headers[SIGNATURE_HEADER]),
});

/**
 * The signed HTTP entry points for partners and sourcing agents, each with a
 * partner key. They keep the raw body, because the signature covers the
 * exact bytes, and never read the session cookie.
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
    const options = { config: { calledByServers: true }, bodyLimit: MAX_BODY_BYTES };
    // Counts and the status only: never the body, the key ID or the signature.
    const log = (req: FastifyRequest, route: string, reply: HttpReply) => {
      const summary =
        route === 'batch' && reply.status === 202
          ? (reply.body as { summary: Record<string, number> }).summary
          : undefined;
      deps.log.info({ requestId: req.id, status: reply.status, summary }, `intake ${route}`);
    };
    scope.post('/api/intake/v1/:source', options, async (req, reply) => {
      const result = await handleSignedBatch(deps, signedRequest(req));
      log(req, 'batch', result);
      return reply.code(result.status).send(result.body);
    });
    scope.post('/api/intake/v1/:source/status', options, async (req, reply) => {
      const result = await handleSignedStatus(deps, signedRequest(req));
      log(req, 'status', result);
      return reply.code(result.status).send(result.body);
    });
  });
}
