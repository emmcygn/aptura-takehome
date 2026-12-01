import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';

beforeEach(() => {
  vi.stubGlobal('scrollTo', () => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

export const account = {
  id: 'expert-1',
  role: 'expert',
  fullName: 'Alex Example',
  email: 'alex@example.test',
} as const;

export type Reply = {
  data?: unknown;
  reason?: string;
  code?: string;
  status?: number;
  retryAfter?: string;
  fields?: Record<string, string[]>;
  plainError?: boolean;
};

export function network(respond: (path: string, input: unknown) => Reply | Promise<Reply>) {
  const fetch = vi.fn(async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    if (url.origin !== location.origin || init?.credentials !== 'same-origin') {
      throw new Error('Expected a same-site request with cookies');
    }
    const path = url.pathname.slice('/api/trpc/'.length);
    const raw = init.body ?? url.searchParams.get('input');
    const input: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined;
    const reply = await respond(path, input);
    const status = reply.status ?? 200;
    const headers = {
      'content-type': 'application/json',
      'x-request-id': 'request-123',
      ...(reply.retryAfter ? { 'retry-after': reply.retryAfter } : {}),
    };
    return new Response(
      JSON.stringify(
        reply.reason
          ? reply.plainError
            ? {
                error: {
                  reason: reply.reason,
                  message: 'Private diagnostics',
                  requestId: 'request-123',
                },
              }
            : {
                error: {
                  code: -32603,
                  message: 'Private diagnostics must stay hidden',
                  data: {
                    code: reply.code ?? 'INTERNAL_SERVER_ERROR',
                    reason: reply.reason,
                    requestId: 'request-123',
                    httpStatus: status,
                    fieldErrors: reply.fields,
                  },
                },
              }
          : { result: { data: reply.data } },
      ),
      { status, headers },
    );
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
