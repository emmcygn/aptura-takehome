import { useSyncExternalStore } from 'react';
import { SITE } from './site';
import { createApi, createApiScope, type ApiScope } from './trpc';

const channelName = `aptura:${SITE}:session-change`;
type Api = ReturnType<typeof createApi>;
type User = NonNullable<Awaited<ReturnType<Api['auth']['me']['query']>>['user']>;
type Status =
  | { state: 'checking' }
  | { state: 'signed-out' }
  | { state: 'ready'; user: User }
  | { state: 'error'; error: unknown };
type Snapshot = Status & { scope: ApiScope; revision: number };

function readEpoch() {
  try {
    return localStorage.getItem(channelName);
  } catch {
    return null;
  }
}

export function createSession() {
  const api = createApi();
  const listeners = new Set<() => void>();
  let channel: BroadcastChannel | undefined;
  let checking: AbortController | undefined;
  let changing = false;
  let snapshot: Snapshot = { state: 'checking', scope: newScope(), revision: 0 };

  function newScope() {
    const epoch = readEpoch();
    const scope: ApiScope = createApiScope(
      () => {
        if (snapshot.scope === scope && snapshot.state === 'ready')
          replace({ state: 'signed-out' });
      },
      () => {
        if (epoch === readEpoch()) return;
        if (snapshot.scope === scope) void check(true);
        throw new DOMException('Session changed', 'AbortError');
      },
    );
    return scope;
  }

  function update(status: Status) {
    snapshot = { ...status, scope: snapshot.scope, revision: snapshot.revision };
    listeners.forEach((notify) => notify());
  }

  function replace(status: Status) {
    checking?.abort();
    checking = undefined;
    snapshot.scope.dispose();
    snapshot = { ...status, scope: newScope(), revision: snapshot.revision + 1 };
    listeners.forEach((notify) => notify());
  }

  function accepted(user: User | null): Status {
    if (user === null) return { state: 'signed-out' };
    if (
      typeof user !== 'object' ||
      (user.role !== 'expert' && user.role !== 'ops') ||
      typeof user.id !== 'string' ||
      typeof user.fullName !== 'string' ||
      typeof user.email !== 'string'
    ) {
      throw new Error('Invalid account response');
    }
    return user.role === SITE ? { state: 'ready', user } : { state: 'signed-out' };
  }

  async function check(force = false, background = false) {
    if (changing || (checking && !force)) return;
    if (force || (!background && snapshot.state !== 'checking')) replace({ state: 'checking' });
    const startedEpoch = readEpoch();
    const operation = new AbortController();
    checking = operation;
    try {
      const verify = () => api.auth.me.query(undefined, { signal: operation.signal });
      // A tab notified at the start of an auth write waits until that write finishes.
      const { user } = navigator.locks
        ? await navigator.locks.request(
            channelName,
            { mode: 'shared', signal: operation.signal },
            verify,
          )
        : await verify();
      if (checking !== operation) return;
      if (startedEpoch !== readEpoch()) {
        void check(true);
        return;
      }
      const next = accepted(user);
      if (
        background &&
        snapshot.state === 'ready' &&
        next.state === 'ready' &&
        next.user.id === snapshot.user.id
      ) {
        update(next);
      } else {
        replace(next);
      }
    } catch (error) {
      if (checking === operation) replace({ state: 'error', error });
    } finally {
      if (checking === operation) checking = undefined;
    }
  }

  function broadcast() {
    try {
      // Only a signal. Checking it in the transport also covers a queued storage event.
      localStorage.setItem(channelName, crypto.randomUUID());
    } catch {
      channel?.postMessage('changed');
    }
  }

  async function change<T>(action: () => Promise<T>, result: (value: T) => Status) {
    if (changing) return;
    changing = true;
    const before = snapshot;
    // Cancel private work at the start of the change. Auth itself uses its own transport.
    replace(before.state === 'ready' ? { state: 'checking' } : { state: 'signed-out' });
    const perform = async () => {
      broadcast();
      let next: Status = { state: 'signed-out' };
      try {
        next = result(await action());
      } catch (error) {
        if (before.state === 'ready') {
          // A lost sign-out reply may have cleared the cookie. Verify before restoring the shell.
          try {
            const { user } = await api.auth.me.query();
            next = accepted(user);
          } catch (checkError) {
            next = { state: 'error', error: checkError };
          }
        }
        throw error;
      } finally {
        broadcast();
        replace(next);
      }
    };
    try {
      if (navigator.locks) await navigator.locks.request(channelName, perform);
      else await perform();
    } finally {
      changing = false;
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    check,
    connect() {
      const onFocus = () => {
        if (document.visibilityState !== 'hidden') void check();
      };
      const onStorage = (event: StorageEvent) => {
        if (event.key === channelName) void check(true);
      };
      const onRestore = (event: PageTransitionEvent) => {
        if (event.persisted) void check(true);
      };
      if (typeof window.BroadcastChannel === 'function') {
        channel = new window.BroadcastChannel(channelName);
        channel.addEventListener('message', () => {
          void check(true);
        });
      }
      window.addEventListener('focus', onFocus);
      window.addEventListener('storage', onStorage);
      window.addEventListener('pageshow', onRestore);
      document.addEventListener('visibilitychange', onFocus);
      const poll = window.setInterval(() => {
        if (document.visibilityState !== 'hidden' && snapshot.state === 'ready')
          void check(false, true);
      }, 60_000);
      void check();
      return () => {
        window.clearInterval(poll);
        channel?.close();
        channel = undefined;
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('pageshow', onRestore);
        document.removeEventListener('visibilitychange', onFocus);
        checking?.abort();
        checking = undefined;
      };
    },
    signIn(input: Parameters<Api['auth']['signIn']['mutate']>[0]) {
      return change(
        () => api.auth.signIn.mutate(input),
        ({ user }) => accepted(user),
      );
    },
    signUp(input: Parameters<Api['auth']['signUp']['mutate']>[0]) {
      return change(
        () => api.auth.signUp.mutate(input),
        ({ user }) => accepted(user),
      );
    },
    signOut() {
      return change(
        () => api.auth.signOut.mutate(),
        ({ ok }) => {
          if (ok !== true) throw new Error('Sign-out was not confirmed');
          return { state: 'signed-out' };
        },
      );
    },
  };
}

export type Session = ReturnType<typeof createSession>;

export function useSession(session: Session) {
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}
