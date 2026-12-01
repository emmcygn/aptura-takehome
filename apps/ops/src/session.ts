import { useSyncExternalStore } from 'react';
import { SITE } from './site';
import { createApi, createApiScope, type ApiScope } from './trpc';

const channelName = `aptura:${SITE}:session-change`;
const pendingPrefix = `${channelName}:`;
type Api = ReturnType<typeof createApi>;
type User = NonNullable<Awaited<ReturnType<Api['auth']['me']['query']>>['user']>;
type Account = { user: User; sessionVersion?: string };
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

function storedChanges() {
  try {
    const pending = Object.keys(localStorage)
      .filter((key) => key.startsWith(pendingPrefix))
      .map((key) => key.slice(pendingPrefix.length));
    return { stamp: localStorage.getItem(channelName), pending };
  } catch {
    return { stamp: null, pending: [] };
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
  const sessionVersion = 'sessionVersion' in reply ? reply.sessionVersion : undefined;
  if (sessionVersion !== undefined && (typeof sessionVersion !== 'string' || !sessionVersion)) {
    throw new Error('Invalid session version');
  }
  return { user, sessionVersion };
}

export function createSession() {
  const api = createApi();
  const listeners = new Set<() => void>();
  const announced = new Set<string>();
  let channel: BroadcastChannel | undefined;
  let broadcastStamp: string | undefined;
  let checking: AbortController | undefined;
  let changing: string | undefined;
  let suspended = false;
  let intent: AuthIntent | undefined;
  let version = 0;
  let lifetime = new AbortController();
  let observed = changes().stamp;
  let snapshot: Snapshot = { state: 'checking', scope: newScope(), revision: 0 };

  function changes() {
    const stored = storedChanges();
    const pending = new Set([...stored.pending, ...announced]);
    return {
      pending: pending.size > 0,
      stamp: JSON.stringify([stored.stamp, broadcastStamp ?? null, [...pending].sort()]),
    };
  }

  function newScope() {
    const scope: ApiScope = createApiScope(
      () => {
        const started = version;
        function assertCurrent() {
          if (observe()) void check();
          if (started !== version || snapshot.scope !== scope || snapshot.state !== 'ready') {
            throw abort();
          }
        }
        assertCurrent();
        return { signal: lifetime.signal, assertCurrent };
      },
      () => {
        if (snapshot.scope === scope) discard({ state: 'signed-out' });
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

  function observe() {
    const { stamp, pending } = changes();
    if (stamp === observed) return false;
    observed = stamp;
    cancelCheck();
    discard({ state: pending ? 'changing' : 'checking' });
    return true;
  }

  async function check() {
    observe();
    if (changing || suspended || changes().pending || checking) return;
    const operation = new AbortController();
    checking = operation;
    pause({ state: 'checking' });
    try {
      const read = () => api.auth.me.query(undefined, { signal: operation.signal });
      const reply = navigator.locks
        ? await navigator.locks.request(
            channelName,
            { mode: 'shared', signal: operation.signal },
            read,
          )
        : await read();
      const account = verified(reply);
      if (checking !== operation) return;
      if (observe()) {
        void check();
        return;
      }
      const previous = snapshot.account;
      const notice =
        account && intent && intent.kind !== 'sign-out' && !matchesIntent(intent, account)
          ? 'A different account is signed in. Check the account name before continuing.'
          : undefined;
      intent = undefined;
      if (!account) discard({ state: 'signed-out' });
      else if (
        previous?.user.id === account.user.id &&
        previous.sessionVersion === account.sessionVersion
      ) {
        snapshot = { ...snapshot, state: 'ready', account, notice };
        notify();
      } else {
        discard({ state: 'ready' }, account, notice);
      }
    } catch (error) {
      if (checking === operation) {
        if (observe()) void check();
        else pause({ state: 'error', error });
      }
    } finally {
      if (checking === operation) checking = undefined;
    }
  }

  function publish(phase: 'start' | 'finish', id: string) {
    try {
      if (phase === 'start') localStorage.setItem(pendingPrefix + id, 'pending');
      else {
        try {
          localStorage.setItem(channelName, id);
        } finally {
          localStorage.removeItem(pendingPrefix + id);
        }
      }
    } catch {
      // Channel delivery covers browsers that deny storage access.
    }
    if (phase === 'start') announced.add(id);
    else {
      announced.delete(id);
      broadcastStamp = id;
    }
    channel?.postMessage({ phase, id });
    observe();
  }

  function matchesIntent(expected: AuthIntent, account?: Account) {
    return expected.kind === 'sign-out'
      ? !account
      : account?.user.email.toLowerCase() === expected.email.toLowerCase();
  }

  async function change(expected: AuthIntent, action: () => Promise<boolean>) {
    observe();
    if (changing || checking || suspended || changes().pending) return;
    const id = crypto.randomUUID();
    changing = id;
    intent = expected;
    publish('start', id);

    let failure: { error: unknown } | undefined;
    const perform = async () => {
      if (!(await action())) throw new Error('Invalid authentication response');
    };
    try {
      if (navigator.locks) await navigator.locks.request(channelName, perform);
      else await perform();
    } catch (error) {
      failure = { error };
    } finally {
      changing = undefined;
      publish('finish', id);
      await check();
    }

    const verified = snapshot.state === 'ready' || snapshot.state === 'signed-out';
    if (verified && matchesIntent(expected, snapshot.account)) return;
    if (failure) throw failure.error;
    if (verified) throw new Error('Authentication result did not match the verified session');
  }

  return {
    getSnapshot: () => snapshot,
    canReveal(revision: number) {
      if (observe()) queueMicrotask(() => void check());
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
        cancelCheck();
        pause({ state: 'suspended' });
      };
      const onVisibility = () => {
        if (document.visibilityState === 'hidden') onHide();
        else onReturn();
      };
      const onStorage = (event: StorageEvent) => {
        if (
          event.key === null ||
          event.key === channelName ||
          event.key.startsWith(pendingPrefix)
        ) {
          if (observe()) void check();
        }
      };
      const onRestore = (event: PageTransitionEvent) => {
        if (event.persisted || suspended) {
          cancelCheck();
          onReturn();
        }
      };
      if (typeof window.BroadcastChannel === 'function') {
        channel = new window.BroadcastChannel(channelName);
        channel.addEventListener('message', (event: MessageEvent<unknown>) => {
          const message = event.data;
          if (message === 'probe') {
            if (changing) channel?.postMessage({ phase: 'start', id: changing });
            return;
          }
          if (
            typeof message !== 'object' ||
            message === null ||
            !('phase' in message) ||
            !('id' in message) ||
            typeof message.id !== 'string' ||
            !/^[a-f0-9-]{36}$/.test(message.id)
          ) {
            return;
          }
          if (message.phase === 'start') announced.add(message.id);
          else if (message.phase === 'finish') {
            announced.delete(message.id);
            broadcastStamp = message.id;
          } else return;
          if (observe()) void check();
        });
        if (changing) channel.postMessage({ phase: 'start', id: changing });
        else channel.postMessage('probe');
      }
      window.addEventListener('focus', onReturn);
      window.addEventListener('storage', onStorage);
      window.addEventListener('pagehide', onHide);
      window.addEventListener('pageshow', onRestore);
      window.addEventListener('popstate', onReturn);
      document.addEventListener('visibilitychange', onVisibility);
      const poll = window.setInterval(() => {
        if (document.visibilityState !== 'hidden' && snapshot.state === 'ready') void check();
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
        async () => (await api.auth.signIn.mutate(input)).user?.role === SITE,
      );
    },
    signUp(input: Parameters<Api['auth']['signUp']['mutate']>[0]) {
      return change(
        { kind: 'sign-up', email: input.email },
        async () => (await api.auth.signUp.mutate(input)).user?.role === SITE,
      );
    },
    signOut() {
      return change(
        { kind: 'sign-out' },
        async () => (await api.auth.signOut.mutate()).ok === true,
      );
    },
  };
}

export type Session = ReturnType<typeof createSession>;

export function useSession(session: Session) {
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}
