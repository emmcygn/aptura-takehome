import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import { fastifyTRPCPlugin, type FastifyTRPCPluginOptions } from '@trpc/server/adapters/fastify';
import fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyServerOptions,
} from 'fastify';
import { createContext } from './context.js';
import type { AppDeps } from './deps.js';
import { trustCloudFrontAndLoadBalancer } from './core/http/client-ip.js';
import { checkReadiness } from './core/http/readiness.js';
import { isAllowedOrigin, siteOf } from './core/http/site.js';
import { runWithRequestId } from './core/request-context.js';
import { registerProviderWebhookRoutes } from './modules/onboarding/webhooks.js';
import { registerIntakeRoutes } from './modules/outreach/intake/http.js';
import { registerSequenceRoutes } from './modules/outreach/sequences/http.js';
import { appRouterFor, type AppRouter } from './router.js';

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
const TRPC_ROUTE = '/api/trpc/:path';
const COOKIE_MUTATIONS = new Set(['auth.signIn', 'auth.signUp', 'auth.signOut']);
const RECEIVE_TIMEOUT_MS = 15_000;
const bodyTimers = new WeakMap<object, NodeJS.Timeout>();
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Builds the HTTP server without listening. Load balancer and container
 * liveness use `/healthz`. `/readyz` checks only database compatibility.
 */
export function buildServer(deps: AppDeps): FastifyInstance {
  const appRouter = appRouterFor(deps.env);
  const production = deps.env.NODE_ENV === 'production';
  const securityHeaders = (requestId: string) => ({
    'x-request-id': requestId,
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    ...(production ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {}),
  });
  const options: FastifyServerOptions = {
    logger: false,
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    trustProxy: production ? trustCloudFrontAndLoadBalancer : false,
    bodyLimit: BODY_LIMIT_BYTES,
    requestTimeout: RECEIVE_TIMEOUT_MS,
    connectionTimeout: 30_000,
    keepAliveTimeout: 65_000,
    routerOptions: { maxParamLength: 5_000 },
    frameworkErrors: (_error, req, genericReply) => {
      const reply: FastifyReply = genericReply as FastifyReply;
      deps.log.info({ requestId: req.id, status: 400 }, 'request refused');
      void reply
        .headers(securityHeaders(req.id))
        .header('connection', 'close')
        .code(400)
        .send(errorBody('bad_request', 'The request could not be read.', req.id));
    },
    clientErrorHandler: (error, socket) => {
      const code = 'code' in error ? error.code : undefined;
      if (!socket.writable || socket.destroyed || code === 'ECONNRESET') return;
      const requestId = randomUUID();
      const [status, reason] =
        code === 'ERR_HTTP_REQUEST_TIMEOUT'
          ? [408, 'Request Timeout']
          : code === 'HPE_HEADER_OVERFLOW'
            ? [431, 'Request Header Fields Too Large']
            : [400, 'Bad Request'];
      const body = JSON.stringify(
        errorBody('bad_request', 'The request could not be read.', requestId),
      );
      const headers = Object.entries(securityHeaders(requestId)).map(
        ([name, value]) => `${name}: ${value}`,
      );
      deps.log.info({ requestId, status }, 'request refused');
      socket.end(
        [
          `HTTP/1.1 ${status} ${reason}`,
          'connection: close',
          'content-type: application/json',
          `content-length: ${Buffer.byteLength(body)}`,
          ...headers,
          '',
          body,
        ].join('\r\n'),
      );
    },
  };
  const app = fastify(options);

  app.addHook('onRequest', async (req, reply) => {
    void reply.headers(securityHeaders(req.id));
    const length = Number(req.headers['content-length'] ?? 0);
    const hasBody = length > 0 || req.headers['transfer-encoding'] !== undefined;
    if (length > BODY_LIMIT_BYTES) {
      return reply
        .header('connection', 'close')
        .code(413)
        .send(errorBody('request_too_large', 'The request is too large.', req.id));
    }
    if (
      !SAFE_METHODS.has(req.method) &&
      req.routeOptions.config.calledByServers !== true &&
      !isAllowedOrigin(req.headers.origin, siteOf(req.headers, deps.env), deps.env)
    ) {
      if (hasBody) void reply.header('connection', 'close');
      return reply
        .code(403)
        .send(errorBody('origin_not_allowed', 'This request is not allowed.', req.id));
    }
    if (hasBody) {
      const timer = setTimeout(() => req.raw.destroy(), RECEIVE_TIMEOUT_MS).unref();
      bodyTimers.set(req, timer);
      req.raw.once('close', () => clearTimeout(timer));
    }
    const trpc = req.routeOptions.url === TRPC_ROUTE;
    const mediaType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
    // Server-to-server routes (signed intake) take a raw JSON body; everything else is tRPC.
    const serverJson =
      req.routeOptions.config.calledByServers === true &&
      req.method === 'POST' &&
      mediaType === 'application/json';
    if (
      hasBody &&
      !serverJson &&
      (!trpc || req.method !== 'POST' || mediaType !== 'application/json')
    ) {
      return reply
        .header('connection', 'close')
        .code(415)
        .send(errorBody('unsupported_body', 'Send procedure inputs as JSON.', req.id));
    }
    if (!trpc) return;

    const params = req.params as { path: string };
    let paths: string[];
    try {
      // Fastify and the tRPC adapter each decode the path.
      paths = decodeURIComponent(params.path).split(',');
    } catch {
      paths = [];
    }
    const streaming = [req.headers['trpc-accept'], req.headers.accept].some((value) =>
      String(value)
        .split(',')
        .some((part) => part.trim() === 'application/jsonl'),
    );
    if (
      streaming ||
      paths.length === 0 ||
      paths.length > MAX_BATCH_SIZE ||
      (paths.length > 1 && paths.some((path) => COOKIE_MUTATIONS.has(path)))
    ) {
      if (hasBody) void reply.header('connection', 'close');
      return reply
        .code(400)
        .send(errorBody('invalid_request', 'This request format is not allowed.', req.id));
    }
  });

  // Closing the server only ends connections that are idle at that moment. One
  // that is still answering would stay open for the whole keep-alive time and
  // hold up the shutdown, so its response ends it.
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
  });
  app.addHook('onSend', async (req, reply) => {
    clearTimeout(bodyTimers.get(req));
    if (closing || reply.statusCode === 413) void reply.header('connection', 'close');
  });

  // After the body is read, which is when Node starts a new async context.
  app.addHook('preHandler', (req, _reply, done) => {
    clearTimeout(bodyTimers.get(req));
    runWithRequestId(req.id, done, (path) => registeredProcedure(appRouter, path) !== undefined);
  });

  app.addHook('onResponse', async (req, reply) => {
    // The load balancer asks every few seconds; only log when something is wrong.
    if (reply.statusCode < 400 && req.routeOptions.url !== TRPC_ROUTE) return;
    deps.log.info(
      {
        requestId: req.id,
        method: req.method,
        path: req.routeOptions.url ?? 'unmatched',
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
        .header('connection', 'close')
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

  registerIntakeRoutes(app, deps);
  registerProviderWebhookRoutes(app, deps);
  registerSequenceRoutes(app, deps);

  void app.register(fastifyTRPCPlugin, {
    prefix: '/api/trpc',
    trpcOptions: {
      router: appRouter,
      maxBatchSize: MAX_BATCH_SIZE,
      createContext: ({ req, res, info }) =>
        createContext(
          deps,
          req,
          res,
          info.calls.every(({ path }) => !COOKIE_MUTATIONS.has(path)),
        ),
      onError: ({ error, path, req }) => {
        const fields = {
          requestId: req.id,
          procedure: registeredProcedure(appRouter, path),
          code: error.code,
        };
        if (error.code === 'INTERNAL_SERVER_ERROR') {
          deps.log.error({ ...fields, err: error.cause ?? error }, 'procedure failed');
        } else if (SERVER_SIDE_REFUSALS.has(error.code)) {
          // A 503 or 504 is our failure, not the caller's: keep what caused it (swarm M4).
          deps.log.warn({ ...fields, err: error.cause ?? error }, 'procedure unavailable');
        } else {
          deps.log.info(fields, 'procedure refused');
        }
      },
    },
  } satisfies FastifyTRPCPluginOptions<AppRouter>);

  return app;
}

const SERVER_SIDE_REFUSALS = new Set<string>([
  'SERVICE_UNAVAILABLE',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
]);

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

/** Only names declared by the application may reach responses or logs. */
function registeredProcedure(appRouter: AppRouter, path: string | undefined): string | undefined {
  return path !== undefined && Object.hasOwn(appRouter._def.procedures, path) ? path : undefined;
}
