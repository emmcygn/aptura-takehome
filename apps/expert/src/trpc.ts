import type { AppRouter } from '@aptura/api';
import { QueryClient, queryOptions } from '@tanstack/react-query';
import { createTRPCClient } from '@trpc/client';
import { httpLink } from '@trpc/client/links/httpLink';
import { ConnectionError, HttpFailure, describeProblem, hasResult } from './problems';

export function combineSignals(first?: AbortSignal | null, second?: AbortSignal | null) {
  if (!first || !second || first === second) {
    return { signal: first ?? second ?? undefined, cleanup() {} };
  }
  const controller = new AbortController();
  const abortFirst = () => controller.abort(first.reason);
  const abortSecond = () => controller.abort(second.reason);
  const cleanup = () => {
    first.removeEventListener('abort', abortFirst);
    second.removeEventListener('abort', abortSecond);
  };
  if (first.aborted) abortFirst();
  else if (second.aborted) abortSecond();
  else {
    first.addEventListener('abort', abortFirst, { once: true });
    second.addEventListener('abort', abortSecond, { once: true });
    controller.signal.addEventListener('abort', cleanup, { once: true });
  }
  return { signal: controller.signal, cleanup };
}

type Authorize = () => {
  /** The account that was signed in when the request started. */
  accountId: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  confirmCurrent: () => Promise<void>;
};

export function createApi(
  authorize?: Authorize,
  onProblem?: (failure: HttpFailure) => void,
  authWrite?: {
    signal: AbortSignal;
    beforeFetch: () => void;
    onHeaders: (response: Response) => void;
  },
  onDispatch?: () => void,
) {
  return createTRPCClient<AppRouter>({
    links: [
      httpLink<AppRouter>({
        url: '/api/trpc',
        async fetch(url, init) {
          const request = authorize?.();
          const combined = combineSignals(request?.signal, init?.signal);
          // The writer owns the actual fetch signal through lock release. tRPC
          // can detach its abort relay when its mutation promise finishes.
          const signal = authWrite?.signal ?? combined.signal;
          const assertCurrent = () => {
            init?.signal?.throwIfAborted();
            signal?.throwIfAborted();
            request?.assertCurrent();
          };
          // Saved now, so a later sign-in can't change who this request is for.
          // The API refuses it if the cookie belongs to someone else.
          const headers = new Headers(init?.headers);
          if (request) headers.set('x-aptura-account', request.accountId);
          try {
            if (request) await request.confirmCurrent();
            assertCurrent();
            authWrite?.beforeFetch();
            let response: Response;
            try {
              onDispatch?.();
              response = await fetch(url, {
                ...init,
                headers,
                signal,
                credentials: 'same-origin',
                cache: 'no-store',
                redirect: 'error',
              });
            } catch {
              assertCurrent();
              throw new ConnectionError();
            }
            authWrite?.onHeaders(response);
            const body: unknown = await response.json().catch(() => undefined);
            if (request) await request.confirmCurrent();
            assertCurrent();
            if (!response.ok || !hasResult(body)) {
              const failure = new HttpFailure(response, body);
              onProblem?.(failure);
              throw failure;
            }
            return new (class extends Response {
              override json() {
                assertCurrent();
                return Promise.resolve(body);
              }
            })();
          } finally {
            combined.cleanup();
          }
        },
      }),
    ],
  });
}

export function createApiScope(authorize: Authorize, onProblem: (failure: HttpFailure) => void) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: (count, error) => {
          const problem = describeProblem(error);
          return count < 1 && problem.retryable && problem.status !== 503;
        },
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  const rpc = createApi(authorize, onProblem);
  const ended = new AbortController();
  return {
    rpc,
    queryClient,
    /** Aborts when this scope is thrown away. A recheck that keeps the scope does not. */
    gone: ended.signal,
    forWrite(onDispatch: () => void) {
      return createApi(authorize, onProblem, undefined, onDispatch);
    },
    query<T>(
      key: readonly unknown[],
      read: (client: typeof rpc, signal: AbortSignal) => Promise<T>,
    ) {
      return queryOptions({
        queryKey: key,
        queryFn: async ({ signal }) => {
          const request = authorize();
          const data = await read(rpc, signal);
          await request.confirmCurrent();
          request.assertCurrent();
          signal.throwIfAborted();
          return data;
        },
      });
    },
    dispose() {
      // First, so anything private kept outside the cache is cleared straight away.
      ended.abort();
      void queryClient.cancelQueries();
      queryClient.clear();
    },
  };
}

export type ApiScope = ReturnType<typeof createApiScope>;
