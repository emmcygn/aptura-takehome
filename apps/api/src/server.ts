import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import { fastifyTRPCPlugin, type FastifyTRPCPluginOptions } from '@trpc/server/adapters/fastify';
import fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { createContext } from './context.js';
import type { AppDeps } from './deps.js';
import { trustCloudFrontAndLoadBalancer } from './core/http/client-ip.js';
import { checkReadiness } from './core/http/readiness.js';
import { isAllowedOrigin, siteOf } from './core/http/site.js';
import { runWithRequestId } from './core/request-context.js';
import { appRouter, type AppRouter } from './router.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * Skips the `Origin` check. Only for routes that other servers call, such
     * as vendor webhooks. They must check the vendor's signature and must
     * never use the session cookie.
     */
    calledByServers?: boolean;
  }
}

/** Files go straight to S3, so requests are small. */
const BODY_LIMIT_BYTES = 1024 * 1024;
const MAX_BATCH_SIZE = 20;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Builds the HTTP server without listening. The load balancer calls `/healthz`
 * and `/readyz`. Everything else is under `/api`, the only path CloudFront
 * forwards.
 */
export function buildServer(deps: AppDeps): FastifyInstance {
  const production = deps.env.NODE_ENV === 'production';
  const options: FastifyServerOptions = {
    // We write one line per request ourselves; Fastify's would include the
    // query string, which holds procedure inputs.
    logger: false,
    genReqId: () => randomUUID(),
    trustProxy: production ? trustCloudFrontAndLoadBalancer : false,
    bodyLimit: BODY_LIMIT_BYTES,
    requestTimeout: 30_000,
    // Longer than the load balancer's 60 seconds, so it never reuses a
    // connection this server is closing.
    keepAliveTimeout: 65_000,
    // tRPC puts all procedure names of a batch in one path segment.
    routerOptions: { maxParamLength: 5_000 },
  };
  const app = fastify(options);

  app.addHook('onRequest', async (req, reply) => {
    void reply.headers({
      'x-request-id': req.id,
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      ...(production ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {}),
    });

    // Browsers always send Origin with these methods, so a missing one is refused too.
    if (SAFE_METHODS.has(req.method) || req.routeOptions.config.calledByServers === true) return;
    if (!isAllowedOrigin(req.headers.origin, siteOf(req.headers, deps.env), deps.env)) {
      return reply
        .code(403)
        .send(errorBody('origin_not_allowed', 'This request is not allowed.', req.id));
    }
  });

  // Closing the server only ends connections that are idle at that moment. One
  // that is still answering would stay open for the whole keep-alive time and
  // hold up the shutdown, so its response ends it.
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
  });
  app.addHook('onSend', async (_req, reply) => {
    if (closing) void reply.header('connection', 'close');
  });

  // After the body is read, which is when Node starts a new async context.
  app.addHook('preHandler', (req, _reply, done) => {
    runWithRequestId(req.id, done);
  });

  app.addHook('onResponse', async (req, reply) => {
    // The load balancer asks every few seconds; only log when something is wrong.
    if (!req.url.startsWith('/api') && reply.statusCode < 400) return;
    deps.log.info(
      {
        requestId: req.id,
        method: req.method,
        path: req.url.split('?', 1)[0]?.slice(0, 500),
        status: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      'request',
    );
  });

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send(errorBody('not_found', 'There is nothing here.', req.id)),
  );

  app.setErrorHandler((error, req, reply) => {
    const status = statusOf(error);
    if (status === 413) {
      return reply
        .code(413)
        .send(errorBody('request_too_large', 'The request is too large.', req.id));
    }
    if (status < 500) {
      return reply
        .code(status)
        .send(errorBody('bad_request', 'The request could not be read.', req.id));
    }
    deps.log.error({ err: error, requestId: req.id }, 'request failed');
    return reply
      .code(500)
      .send(errorBody('internal_error', 'Something went wrong. Please try again.', req.id));
  });

  void app.register(cookie);

  app.get('/healthz', () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    const { ready, checks } = await checkReadiness(deps);
    return reply.code(ready ? 200 : 503).send({ ok: ready, checks });
  });

  void app.register(fastifyTRPCPlugin, {
    prefix: '/api/trpc',
    trpcOptions: {
      router: appRouter,
      maxBatchSize: MAX_BATCH_SIZE,
      createContext: ({ req, res }) => createContext(deps, req, res),
      onError: ({ error, path, req }) => {
        const fields = { requestId: req.id, procedure: path?.slice(0, 200), code: error.code };
        if (error.code === 'INTERNAL_SERVER_ERROR') {
          deps.log.error({ ...fields, err: error.cause ?? error }, 'procedure failed');
        } else {
          deps.log.info(fields, 'procedure refused');
        }
      },
    },
  } satisfies FastifyTRPCPluginOptions<AppRouter>);

  return app;
}

/** The same fields as a tRPC error's `data`, for everything that is not tRPC. */
function errorBody(reason: string, message: string, requestId: string) {
  return { error: { reason, message, requestId } };
}

function statusOf(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const { statusCode } = error;
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode <= 599) return statusCode;
  }
  return 500;
}
