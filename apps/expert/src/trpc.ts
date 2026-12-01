import type { AppRouter } from '@aptura/api';
import { QueryClient } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { ConnectionError, describeProblem, readFailure } from './problems';

export function createApi(
  lifetime?: AbortSignal,
  onExpired?: () => void,
  assertCurrent?: () => void,
) {
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: '/api/trpc',
        async fetch(url, init) {
          const signals = [lifetime, init?.signal].filter((signal) => signal != null);
          const signal = signals.length ? AbortSignal.any(signals) : undefined;
          signal?.throwIfAborted();
          assertCurrent?.();
          let response: Response;
          try {
            response = await fetch(url, {
              ...init,
              signal,
              credentials: 'same-origin',
              cache: 'no-store',
              redirect: 'error',
            });
            // tRPC uses JSON responses. Check the session after the body arrives as well as headers.
            if (lifetime) {
              const body = await response.arrayBuffer();
              response = new Response(body.byteLength ? body : null, response);
            }
          } catch {
            signal?.throwIfAborted();
            throw new ConnectionError();
          }
          signal?.throwIfAborted();
          assertCurrent?.();
          if (response.status === 401 && onExpired) {
            const body: unknown = await response
              .clone()
              .json()
              .catch(() => undefined);
            signal?.throwIfAborted();
            assertCurrent?.();
            if (readFailure(body).reason === 'signed_out') onExpired();
          }
          return response;
        },
      }),
    ],
  });
}

export function createApiScope(onExpired: () => void, assertCurrent: () => void) {
  const lifetime = new AbortController();
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: (count, error) => count < 1 && describeProblem(error).retryable,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  const rpc = createApi(lifetime.signal, onExpired, assertCurrent);
  return {
    rpc,
    queryClient,
    trpc: createTRPCOptionsProxy<AppRouter>({ client: rpc, queryClient }),
    dispose() {
      lifetime.abort();
      void queryClient.cancelQueries();
      queryClient.clear();
    },
  };
}

export type ApiScope = ReturnType<typeof createApiScope>;
