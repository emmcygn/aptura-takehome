// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createApiScope } from './trpc';

it('keeps the account it started with, even if someone else signs in before it is sent', async () => {
  let accountId = 'account-a';
  let confirm = () => {};
  const waiting = new Promise<void>((resolve) => {
    confirm = resolve;
  });
  const sent: Headers[] = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers));
    return Promise.resolve(Response.json({ result: { data: [] } }));
  });
  const signal = new AbortController().signal;
  const authorize = vi.fn(() => ({
    accountId,
    signal,
    assertCurrent() {},
    confirmCurrent: () => waiting,
  }));
  const scope = createApiScope(authorize, () => {});

  const read = scope.rpc.onboarding.myOffers.query();
  // The request has started, but it's still waiting to be sent.
  await vi.waitFor(() => expect(authorize).toHaveBeenCalledTimes(1));
  expect(sent).toEqual([]);
  accountId = 'account-b';
  confirm();
  await read;
  await scope.forWrite(() => {}).onboarding.myOffers.query();

  expect(sent.map((headers) => headers.get('x-aptura-account'))).toEqual([
    'account-a',
    'account-b',
  ]);
  vi.unstubAllGlobals();
});
