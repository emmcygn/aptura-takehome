import { useSyncExternalStore } from 'react';
import { ConnectionError, SessionFenceError, describeProblem } from './problems';
import { SITE } from './site';
import { createApi, createApiScope, type ApiScope } from './trpc';

const channelName = `aptura:${SITE}:session-change`;
const pendingPrefix = `${channelName}:`;
type Api = ReturnType<typeof createApi>;
type User = NonNullable<Awaited<ReturnType<Api['auth']['me']['query']>>['user']>;
type Account = { user: User };
type Status =
  | { state: 'checking' | 'changing' | 'suspended' | 'signed-out' }
  | { state: 'ready' }
  | { state: 'error'; error: unknown };
type Snapshot = Status & {
  account?: Account;
  scope: ApiScope;
  revision: number;
  notice?: string;
};
type AuthIntent = { kind: 'sign-in' | 'sign-up'; email: string } | { kind: 'sign-out' };

const requestTimeout = 30_000;
const lockRetryDelay = 200;
type Phase = 'start' | 'dispatched' | 'signing-out' | 'settled';

function readFence() {
  if (!navigator.locks) return undefined;
  try {
    const stamp = localStorage.getItem(channelName);
    // Older builds recorded separate markers with no proof of dispatch or completion.
    const legacy = Object.keys(localStorage).some((key) => key.startsWith(pendingPrefix));
    if (legacy) return { stamp, phase: 'legacy' as const };
    if (stamp === null) return { stamp, phase: 'settled' as const };
    const entry = /^([a-f0-9-]{36}):(start|dispatched|signing-out|settled)$/.exec(stamp);
    if (entry) return { stamp, phase: entry[2] as Phase };
    return /^[a-f0-9-]{36}$/.test(stamp) ? { stamp, phase: 'settled' as const } : undefined;
  } catch {
    return undefined;
  }
}

function abort() {
  return new DOMException('Session verification required', 'AbortError');
}

function verified(reply: Awaited<ReturnType<Api['auth']['me']['query']>>): Account | undefined {
  const { user } = reply;
  if (user === null) return undefined;
  if (
    typeof user !== 'object' ||
    (user.role !== 'expert' && user.role !== 'ops') ||
    typeof user.id !== 'string' ||
    typeof user.fullName !== 'string' ||
    typeof user.email !== 'string'
  ) {
    throw new Error('Invalid account response');
  }
  if (user.role !== SITE) return undefined;
  return { user };
}

export function createSession() {
  const api = createApi();
  const listeners = new Set<() => void>();
  let channel: BroadcastChannel | undefined;
  let checking: AbortController | undefined;
  let retry: number | undefined;
  let changing = false;
  let suspended = false;
  let intent: AuthIntent | undefined;
  let sessionProblem: { userId: string; message: string } | undefined;
  let version = 0;
  let lifetime = new AbortController();
  let observed = readFence()?.stamp;
  let snapshot: Snapshot = { state: 'checking', scope: newScope(), revision: 0 };

  function record(id: string, phase: Phase) {
    const stamp = `${id}:${phase}`;
    try {
      localStorage.setItem(channelName, stamp);
      if (localStorage.getItem(channelName) !== stamp) throw new Error('Session marker not saved');
    } catch {
      throw new SessionFenceError('unavailable');
    }
    try {
      channel?.postMessage('changed');
    } catch {
      // Notifications are hints. Every acceptance reads the marker under the lock.
    }
  }

  function newScope() {
    const scope: ApiScope = createApiScope(
      () => {
        const started = version;
        function assertCurrent() {
          const fence = readFence();
          if (!fence || fence.stamp !== observed || fence.phase !== 'settled') {
            if (snapshot.state === 'ready') void check();
            throw abort();
          }
          if (started !== version || snapshot.scope !== scope || snapshot.state !== 'ready') {
            throw abort();
          }
        }
        assertCurrent();
        const signal = lifetime.signal;
        return {
          signal,
          assertCurrent,
          async confirmCurrent() {
            await navigator.locks.request(channelName, { mode: 'shared', signal }, assertCurrent);
            assertCurrent();
          },
        };
      },
      (failure) => {
        if (snapshot.scope !== scope) return;
        if (failure.status === 401 && failure.reason === 'signed_out') {
          discard({ state: 'signed-out' });
        } else if (
          failure.status === 409 &&
          (failure.reason === 'session_changed' ||
            (String(SITE) === 'expert' && failure.reason === 'expert_erased'))
        ) {
          if (snapshot.account) {
            sessionProblem = {
              userId: snapshot.account.user.id,
              message: describeProblem(failure).message,
            };
          }
          discard({ state: 'checking' });
          void check();
        }
      },
    );
    return scope;
  }

  function notify() {
    listeners.forEach((listener) => listener());
  }

  function pauseRequests() {
    version++;
    lifetime.abort();
    lifetime = new AbortController();
    void snapshot.scope.queryClient.cancelQueries();
  }

  function pause(status: Status) {
    if (snapshot.state === 'ready') pauseRequests();
    snapshot = {
      ...status,
      scope: snapshot.scope,
      account: snapshot.account,
      revision: snapshot.revision,
    };
    notify();
  }

  function discard(status: Status, account?: Account, notice?: string) {
    pauseRequests();
    snapshot.scope.dispose();
    snapshot = { ...status, account, notice, scope: newScope(), revision: version };
    notify();
  }

  function cancelCheck() {
    checking?.abort();
    checking = undefined;
  }

  async function check() {
    if (changing || suspended || checking) return;
    window.clearTimeout(retry);
    const initial = readFence();
    if (initial?.stamp !== observed || !initial) {
      observed = initial?.stamp;
      discard({ state: 'checking' });
    }
    const operation = new AbortController();
    checking = operation;
    pause({ state: initial?.phase === 'settled' ? 'checking' : 'changing' });
    const timeout = window.setTimeout(() => operation.abort(), requestTimeout);
    try {
      if (!initial || !navigator.locks) throw new SessionFenceError('unavailable');
      const result = await navigator.locks.request(
        channelName,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) return;
          const fence = readFence();
          if (!fence) throw new SessionFenceError('unavailable');
          const account = verified(
            await api.auth.me.query(undefined, { signal: operation.signal }),
          );
          const current = readFence();
          if (!current || current.stamp !== fence.stamp || current.phase !== fence.phase) {
            throw new SessionFenceError('unavailable');
          }
          // A detached tab cannot dispatch after losing its lock. Once the request
          // has been sent, only response headers or proof of revocation settle it.
          // Sign-out cannot set a cookie, and null proves there is no session to reveal.
          if (fence.phase === 'start' || (fence.phase === 'signing-out' && !account)) {
            record(crypto.randomUUID(), 'settled');
          } else if (fence.phase !== 'settled') {
            throw new SessionFenceError('unsettled');
          }
          return { account, fence: readFence() };
        },
      );
      if (checking !== operation) return;
      if (!result) {
        pause({ state: 'changing' });
        retry = window.setTimeout(() => void check(), lockRetryDelay);
        return;
      }
      const current = readFence();
      if (
        !result.fence ||
        !current ||
        result.fence.stamp !== current.stamp ||
        current.phase !== 'settled'
      ) {
        discard({ state: 'checking' });
        retry = window.setTimeout(() => void check(), 0);
        return;
      }
      const { account } = result;
      if (observed !== result.fence.stamp) {
        observed = result.fence.stamp;
        discard({ state: 'checking' });
      }
      const previous = snapshot.account;
      const notice =
        account && intent && intent.kind !== 'sign-out' && !matchesIntent(intent, account)
          ? 'A different account is signed in. Check the account name before continuing.'
          : account && sessionProblem?.userId === account.user.id
            ? sessionProblem.message
            : undefined;
      if (!account || sessionProblem?.userId !== account.user.id) sessionProblem = undefined;
      intent = undefined;
      if (!account) discard({ state: 'signed-out' });
      else if (previous?.user.id === account.user.id) {
        snapshot = { ...snapshot, state: 'ready', account, notice };
        notify();
      } else {
        discard({ state: 'ready' }, account, notice);
      }
    } catch (error) {
      if (checking === operation) {
        pause({ state: 'error', error: operation.signal.aborted ? new ConnectionError() : error });
      }
    } finally {
      window.clearTimeout(timeout);
      if (checking === operation) checking = undefined;
    }
  }

  function matchesIntent(expected: AuthIntent, account?: Account) {
    return expected.kind === 'sign-out'
      ? !account
      : account?.user.email.toLowerCase() === expected.email.toLowerCase();
  }

  async function change(
    expected: AuthIntent,
    action: (client: Api, signal: AbortSignal) => Promise<boolean>,
  ) {
    if (changing || checking || suspended) return;
    const fence = readFence();
    if (!fence || fence.stamp !== observed || fence.phase !== 'settled') {
      await check();
      throw new SessionFenceError('unavailable');
    }
    const hadAccount = Boolean(snapshot.account);
    changing = true;
    sessionProblem = undefined;
    intent = expected;
    discard({ state: 'changing' });
    const operation = new AbortController();
    const timeout = window.setTimeout(() => operation.abort(), requestTimeout);
    let failure: { error: unknown } | undefined;
    try {
      await navigator.locks.request(channelName, { ifAvailable: true }, async (lock) => {
        const current = readFence();
        if (!lock || !current || current.phase !== 'settled' || current.stamp !== fence.stamp) {
          throw new SessionFenceError('unavailable');
        }
        const id = crypto.randomUUID();
        record(id, 'start');
        const writer = createApi(undefined, undefined, {
          beforeFetch() {
            operation.signal.throwIfAborted();
            record(id, expected.kind === 'sign-out' ? 'signing-out' : 'dispatched');
          },
          onHeaders(response) {
            // Final headers settle any cookie change. A gateway can send its own
            // response while an origin write can still revoke the previous session.
            const requestId = response.headers.get('x-request-id') ?? '';
            const fromApi = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId);
            if ((hadAccount || expected.kind === 'sign-out') && !fromApi) return;
            record(id, 'settled');
          },
        });
        if (!(await action(writer, operation.signal))) {
          throw new Error('Invalid authentication response');
        }
      });
    } catch (error) {
      failure = { error };
    } finally {
      window.clearTimeout(timeout);
      changing = false;
      await check();
      if (
        snapshot.state === 'error' &&
        snapshot.error instanceof SessionFenceError &&
        snapshot.error.kind === 'unsettled' &&
        failure?.error instanceof Error &&
        failure.error.cause instanceof ConnectionError
      ) {
        pause({ state: 'error', error: new SessionFenceError('lost') });
      }
    }

    const settled = snapshot.state === 'ready' || snapshot.state === 'signed-out';
    if (settled && matchesIntent(expected, snapshot.account)) return;
    if (failure) throw failure.error;
    if (settled) throw new Error('Authentication result did not match the verified session');
  }

  return {
    getSnapshot: () => snapshot,
    canReveal(revision: number) {
      const fence = readFence();
      if (!fence || fence.stamp !== observed || fence.phase !== 'settled') {
        queueMicrotask(() => void check());
        return false;
      }
      return snapshot.state === 'ready' && snapshot.revision === revision;
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    check,
    connect() {
      const onReturn = () => {
        if (document.visibilityState === 'hidden') return;
        suspended = false;
        void check();
      };
      const onHide = () => {
        suspended = true;
        window.clearTimeout(retry);
        cancelCheck();
        pause({ state: 'suspended' });
      };
      const onVisibility = () => {
        if (document.visibilityState === 'hidden') onHide();
        else onReturn();
      };
      const onChange = () => {
        const fence = readFence();
        if (!fence || fence.stamp !== observed || fence.phase !== 'settled') void check();
      };
      const onStorage = (event: StorageEvent) => {
        if (
          event.key === null ||
          event.key === channelName ||
          event.key.startsWith(pendingPrefix)
        ) {
          onChange();
        }
      };
      const onRestore = (event: PageTransitionEvent) => {
        if (event.persisted || suspended) {
          cancelCheck();
          onReturn();
        }
      };
      try {
        if (typeof window.BroadcastChannel === 'function') {
          channel = new window.BroadcastChannel(channelName);
          channel.addEventListener('message', onChange);
        }
      } catch {
        // Storage events and lock acquisition also observe changes.
      }
      window.addEventListener('focus', onReturn);
      window.addEventListener('storage', onStorage);
      window.addEventListener('pagehide', onHide);
      window.addEventListener('pageshow', onRestore);
      window.addEventListener('popstate', onReturn);
      document.addEventListener('visibilitychange', onVisibility);
      const poll = window.setInterval(() => {
        if (
          document.visibilityState !== 'hidden' &&
          (snapshot.state === 'ready' || readFence()?.phase === 'signing-out')
        ) {
          void check();
        }
      }, 60_000);
      if (document.visibilityState === 'hidden') onHide();
      else onReturn();
      return () => {
        window.clearInterval(poll);
        channel?.close();
        channel = undefined;
        window.removeEventListener('focus', onReturn);
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('pagehide', onHide);
        window.removeEventListener('pageshow', onRestore);
        window.removeEventListener('popstate', onReturn);
        document.removeEventListener('visibilitychange', onVisibility);
        onHide();
      };
    },
    signIn(input: Parameters<Api['auth']['signIn']['mutate']>[0]) {
      return change(
        { kind: 'sign-in', email: input.email },
        async (client, signal) =>
          (await client.auth.signIn.mutate(input, { signal })).user?.role === SITE,
      );
    },
    signUp(input: Parameters<Api['auth']['signUp']['mutate']>[0]) {
      return change(
        { kind: 'sign-up', email: input.email },
        async (client, signal) =>
          (await client.auth.signUp.mutate(input, { signal })).user?.role === SITE,
      );
    },
    signOut() {
      return change(
        { kind: 'sign-out' },
        async (client, signal) =>
          (await client.auth.signOut.mutate(undefined, { signal })).ok === true,
      );
    },
  };
}

export type Session = ReturnType<typeof createSession>;

export function useSession(session: Session) {
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}
