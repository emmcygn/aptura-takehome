/*
 * When a page leaves (a new document, a reload, an in-app route change or closing), the
 * browser or the app ends the reads that page was still running: tRPC queries and lazily
 * loaded app code. Those GETs fail with net::ERR_ABORTED, which is not a fault. Anything
 * else that fails still is: mutations, HTTP errors, other network errors, and aborts while
 * the page stays where it is.
 */

/** How far apart a page's navigation and the abort it caused can be. */
export const LEAVE_WINDOW_MS = 3_000;

export interface AbortedRequest {
  method: string;
  url: string;
  error: string;
  /** The page's navigation count when the request started. */
  startedAt: number;
  /** Clock time when the request failed. */
  failedAt: number;
}

export interface Navigation {
  /** The page's navigation count after this navigation. */
  count: number;
  /** Clock time of the navigation. */
  at: number;
}

/**
 * A read a leaving page may drop: a tRPC query (a GET to /api/trpc/) or a built app file
 * under /assets/. tRPC mutations are POSTs and never count.
 */
export function isLeavableRead(method: string, url: string) {
  const path = URL.parse(url)?.pathname;
  return (
    method === 'GET' &&
    path !== undefined &&
    (path.startsWith('/api/trpc/') || path.startsWith('/assets/'))
  );
}

/**
 * True when an aborted read was ended because its page left: the page navigated,
 * reloaded or closed after the query started, close in time to the abort.
 */
export function abortedByLeaving(request: AbortedRequest, navigations: readonly Navigation[]) {
  if (request.error !== 'net::ERR_ABORTED' || !isLeavableRead(request.method, request.url)) {
    return false;
  }
  return navigations.some(
    (navigation) =>
      navigation.count > request.startedAt &&
      Math.abs(navigation.at - request.failedAt) <= LEAVE_WINDOW_MS,
  );
}
