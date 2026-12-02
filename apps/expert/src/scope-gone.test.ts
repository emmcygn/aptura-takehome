// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSession, type Session } from './session';
import { SITE } from './site';
import { account, network, type Reply } from './test/network';
import { createApiScope } from './trpc';

const marker = `aptura:${SITE}:session-change`;
const settled = () => `${crypto.randomUUID()}:settled`;
const otherAccount = { ...account, id: 'e5ebaca8-e4ce-4df1-9c71-120b262f0d2f' };

function newScope() {
  const signal = new AbortController().signal;
  return createApiScope(
    () => ({
      accountId: 'account',
      signal,
      assertCurrent() {},
      confirmCurrent: () => Promise.resolve(),
    }),
    () => undefined,
  );
}

describe('a scope that is thrown away', () => {
  it('says so before it clears anything, once, and gives out only the signal', () => {
    const scope = newScope();
    const steps: string[] = [];
    scope.gone.addEventListener('abort', () => steps.push('gone'));
    vi.spyOn(scope.queryClient, 'cancelQueries').mockImplementation(() => {
      steps.push('cancel');
      return Promise.resolve();
    });
    vi.spyOn(scope.queryClient, 'clear').mockImplementation(() => steps.push('clear'));
    expect(scope.gone).toBeInstanceOf(AbortSignal);
    expect(Object.values(scope).some((value) => value instanceof AbortController)).toBe(false);
    expect(scope.gone.aborted).toBe(false);

    scope.dispose();
    scope.dispose();

    expect(scope.gone.aborted).toBe(true);
    expect(steps.filter((step) => step === 'gone')).toHaveLength(1);
    expect(steps.slice(0, 3)).toEqual(['gone', 'cancel', 'clear']);
  });

  it('leaves other scopes alone', () => {
    const [first, second] = [newScope(), newScope()];
    first.dispose();
    expect(second.gone.aborted).toBe(false);
  });
});

describe('when a session throws its scope away', () => {
  let disconnect: (() => void) | undefined;
  afterEach(() => disconnect?.());

  async function ready(respond: (path: string) => Reply | Promise<Reply>) {
    network(respond);
    const session: Session = createSession();
    disconnect = session.connect();
    await vi.waitFor(() => expect(session.getSnapshot().state).toBe('ready'));
    return { session, scope: session.getSnapshot().scope };
  }

  it('keeps the scope after an ordinary recheck', async () => {
    const { session, scope } = await ready(() => ({ data: { user: account } }));
    const state = vi.fn();
    const stop = session.subscribe(() => state(session.getSnapshot().state));
    window.dispatchEvent(new Event('focus'));
    await session.check();
    stop();
    // The page is never covered, so nothing is hidden either.
    expect(state.mock.calls.flat().every((value) => value === 'ready')).toBe(true);
    expect(session.getSnapshot().scope).toBe(scope);
    expect(scope.gone.aborted).toBe(false);
  });

  it('keeps it when the page is covered but the marker is unchanged', async () => {
    const { session, scope } = await ready(() => ({ data: { user: account } }));
    window.dispatchEvent(new StorageEvent('storage', { key: marker }));
    expect(session.getSnapshot().state).toBe('checking');
    expect(scope.gone.aborted).toBe(false);
    await vi.waitFor(() => expect(session.getSnapshot().state).toBe('ready'));

    window.dispatchEvent(new Event('pagehide'));
    expect(session.getSnapshot().state).toBe('suspended');
    expect(scope.gone.aborted).toBe(false);
    window.dispatchEvent(new Event('pageshow'));
    await vi.waitFor(() => expect(session.getSnapshot().state).toBe('ready'));
    expect(session.getSnapshot().scope).toBe(scope);
    expect(scope.gone.aborted).toBe(false);
  });

  it('ends it when sign-out starts, before the server replies', async () => {
    let resolve: (reply: Reply) => void = () => undefined;
    const promise = new Promise<Reply>((done) => {
      resolve = done;
    });
    let signedOut = false;
    const { session, scope } = await ready((path) => {
      if (path !== 'auth.signOut') return { data: { user: signedOut ? null : account } };
      return promise.then((reply) => {
        signedOut = true;
        return reply;
      });
    });
    const signOut = session.signOut();
    expect(scope.gone.aborted).toBe(true);
    expect(session.getSnapshot().scope.gone.aborted).toBe(false);
    resolve({ data: { ok: true } });
    await signOut;
    expect(session.getSnapshot().state).toBe('signed-out');
  });

  it.each([
    ['another account', otherAccount],
    ['nobody', null],
  ])('ends it when a recheck finds %s', async (_name, next) => {
    let user: typeof account | null = account;
    const { session, scope } = await ready(() => ({ data: { user } }));
    user = next;
    await session.check();
    expect(scope.gone.aborted).toBe(true);
    expect(session.getSnapshot().scope).not.toBe(scope);
    expect(session.getSnapshot().scope.gone.aborted).toBe(false);
  });

  it.each([
    ['changed', () => localStorage.setItem(marker, settled())],
    ['missing', () => localStorage.removeItem(marker)],
  ])('ends it for the same account when the marker is %s', async (_name, change) => {
    localStorage.setItem(marker, settled());
    const { session, scope } = await ready(() => ({ data: { user: account } }));
    change();
    await session.check();
    expect(scope.gone.aborted).toBe(true);
    await vi.waitFor(() => expect(session.getSnapshot().state).toBe('ready'));
    expect(session.getSnapshot().account?.user.id).toBe(account.id);
    expect(session.getSnapshot().scope).not.toBe(scope);
    expect(session.getSnapshot().scope.gone.aborted).toBe(false);
  });

  it.each([
    [401, 'signed_out'],
    [409, 'session_changed'],
    [409, 'expert_erased'],
  ] as const)('ends it after a %i %s reply', async (status, reason) => {
    const { scope } = await ready((path) =>
      path === 'auth.me' ? { data: { user: account } } : { status, reason },
    );
    await expect(scope.rpc.files.confirmUpload.mutate({ fileId: 'demo' })).rejects.toThrow();
    expect(scope.gone.aborted).toBe(true);
  });
});
