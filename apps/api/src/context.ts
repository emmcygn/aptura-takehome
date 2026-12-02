import type { UserRole } from '@aptura/db';
// Adds `cookies` and `setCookie` to Fastify's types. Front-ends load this file
// for `AppRouter` without `server.ts`, so it has to bring them itself.
import type {} from '@fastify/cookie';
import { getTRPCErrorFromUnknown } from '@trpc/server';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { findSession, renewSession, SESSION_COOKIE_SECONDS } from './core/auth/sessions.js';
import { checkRequestDeadline } from './core/http/deadline.js';
import { storableIp } from './core/http/client-ip.js';
import {
  ACCOUNT_HEADER,
  isAllowedOrigin,
  sessionCookieName,
  siteOf,
  type Site,
} from './core/http/site.js';
import type { AppDeps } from './deps.js';
import { toTrpcError } from './errors.js';

/** The HTTP side of a request. Only the auth router needs it. */
export interface HttpSession {
  ip: string;
  userAgent: string | null;
  /** The raw session cookie, if any. */
  token: string | null;
  setToken(token: string): void;
}

export interface Context extends AppDeps {
  /**
   * The signed-in user, and only when they are using their own site. Null for
   * everyone else, including an ops session that arrives through the expert site.
   */
  user: { id: string; role: UserRole } | null;
  requestId: string;
  /** The app the request came through; null when unknown. */
  site: Site | null;
  /** There is a live session, but its role does not belong on this site. */
  wrongSite: boolean;
  /** From `ACCOUNT_HEADER`. Undefined only if the request didn't send it. */
  pageAccountId?: string | string[] | undefined;
  http: HttpSession;
  renewSession?: () => Promise<void>;
  deadline?: AbortSignal;
}

export async function createContext(
  deps: AppDeps,
  req: FastifyRequest,
  reply: FastifyReply,
  trackActivity: boolean,
): Promise<Context> {
  const disconnected = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableEnded) disconnected.abort();
  });
  const deadline = AbortSignal.any([AbortSignal.timeout(20_000), disconnected.signal]);
  const site = siteOf(req.headers, deps.env);
  const http = httpSession(deps, site, req, reply);
  const token = http.token;
  const session =
    token === null
      ? null
      : await findSession(deps.db, token).catch((error: unknown) => {
          throw toTrpcError(getTRPCErrorFromUnknown(error));
        });
  const wrongSite = session !== null && session.user.role !== site;
  const origin = req.headers.origin;
  const sameOrigin =
    req.headers['sec-fetch-site'] !== 'cross-site' &&
    (origin === undefined
      ? req.headers['sec-fetch-site'] === 'same-origin'
      : isAllowedOrigin(origin, site, deps.env));
  const eligible =
    trackActivity &&
    (req.method === 'GET' || req.method === 'POST') &&
    sameOrigin &&
    !wrongSite &&
    session !== null &&
    token !== null;

  let renewal: Promise<void> | undefined;
  return {
    ...deps,
    log: deps.log.child({ requestId: req.id }),
    user: session === null || wrongSite ? null : session.user,
    requestId: req.id,
    site,
    wrongSite,
    pageAccountId: req.headers[ACCOUNT_HEADER],
    http,
    deadline,
    ...(eligible
      ? {
          renewSession: () =>
            (renewal ??= (async () => {
              checkRequestDeadline(deadline);
              await renewSession(deps.db, session, deadline);
            })()),
        }
      : {}),
  };
}

function httpSession(
  deps: AppDeps,
  site: Site | null,
  req: FastifyRequest,
  reply: FastifyReply,
): HttpSession {
  const name = site === null ? null : sessionCookieName(site, deps.env);
  // No Domain attribute, so the cookie belongs to exactly this host.
  const attributes = {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: deps.env.NODE_ENV === 'production',
  } as const;
  const cookieToWrite = (): string => {
    if (name === null) throw new Error('cannot set a session cookie without a site');
    if (reply.raw.headersSent) {
      throw new Error('the session cookie must be set before the response (do not stream auth)');
    }
    return name;
  };
  return {
    ip: storableIp(req.ip) ?? 'unknown',
    userAgent: req.headers['user-agent'] ?? null,
    token: (name === null ? undefined : req.cookies[name]) || null,
    setToken: (token) => {
      void reply.setCookie(cookieToWrite(), token, {
        ...attributes,
        maxAge: SESSION_COOKIE_SECONDS,
      });
    },
  };
}
