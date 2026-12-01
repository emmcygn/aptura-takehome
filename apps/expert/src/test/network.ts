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

const errors: Record<number, readonly [number, string]> = {
  400: [-32600, 'BAD_REQUEST'],
  401: [-32001, 'UNAUTHORIZED'],
  403: [-32003, 'FORBIDDEN'],
  404: [-32004, 'NOT_FOUND'],
  409: [-32009, 'CONFLICT'],
  410: [-32010, 'GONE'],
  413: [-32013, 'PAYLOAD_TOO_LARGE'],
  429: [-32029, 'TOO_MANY_REQUESTS'],
  500: [-32603, 'INTERNAL_SERVER_ERROR'],
  503: [-32603, 'SERVICE_UNAVAILABLE'],
};

export function network(respond: (path: string, input: unknown) => Reply | Promise<Reply>) {
  const fetch = vi.fn(async (resource: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(resource), location.origin);
    if (
      url.origin !== location.origin ||
      init?.credentials !== 'same-origin' ||
      !url.pathname.startsWith('/api/trpc/') ||
      url.pathname.includes(',') ||
      url.searchParams.has('batch')
    ) {
      throw new Error('Expected a same-site request with cookies');
    }
    const path = url.pathname.slice('/api/trpc/'.length);
    const raw = init.body ?? url.searchParams.get('input');
    const input: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined;
    const reply = await respond(path, input);
    const status = reply.status ?? 200;
    const [numeric, code] = errors[status] ?? [-32603, 'INTERNAL_SERVER_ERROR'];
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
                  code: numeric,
                  message: 'Private diagnostics must stay hidden',
                  data: {
                    code: reply.code ?? code,
                    reason: reply.reason,
                    requestId: 'request-123',
                    httpStatus: status,
                    ...(reply.reason === 'invalid_input' && reply.fields
                      ? { fieldErrors: reply.fields }
                      : {}),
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
