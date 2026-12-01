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

type Authorize = () => { signal: AbortSignal; assertCurrent: () => void };

export function createApi(authorize?: Authorize, onExpired?: () => void) {
  return createTRPCClient<AppRouter>({
    links: [
      httpLink<AppRouter>({
        url: '/api/trpc',
        async fetch(url, init) {
          const request = authorize?.();
          const { signal, cleanup } = combineSignals(request?.signal, init?.signal);
          const assertCurrent = () => {
            init?.signal?.throwIfAborted();
            signal?.throwIfAborted();
            request?.assertCurrent();
          };
          try {
            assertCurrent();
            let response: Response;
            try {
              response = await fetch(url, {
                ...init,
                signal,
                credentials: 'same-origin',
                cache: 'no-store',
                redirect: 'error',
              });
            } catch {
              assertCurrent();
              throw new ConnectionError();
            }
            const body: unknown = await response.json().catch(() => undefined);
            assertCurrent();
            if (!response.ok || !hasResult(body)) {
              const failure = new HttpFailure(response, body);
              if (failure.status === 401 && failure.reason === 'signed_out') onExpired?.();
              throw failure;
            }
            return new (class extends Response {
              override json() {
                assertCurrent();
                return Promise.resolve(body);
              }
            })();
          } finally {
            cleanup();
          }
        },
      }),
    ],
  });
}

export function createApiScope(authorize: Authorize, onExpired: () => void) {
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
  const rpc = createApi(authorize, onExpired);
  return {
    rpc,
    queryClient,
    query<T>(
      key: readonly unknown[],
      read: (client: typeof rpc, signal: AbortSignal) => Promise<T>,
    ) {
      return queryOptions({
        queryKey: key,
        queryFn: async ({ signal }) => {
          const request = authorize();
          const data = await read(rpc, signal);
          request.assertCurrent();
          signal.throwIfAborted();
          return data;
        },
      });
    },
    dispose() {
      void queryClient.cancelQueries();
      queryClient.clear();
    },
  };
}

export type ApiScope = ReturnType<typeof createApiScope>;
