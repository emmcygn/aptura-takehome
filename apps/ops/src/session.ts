import { TRPCClientError } from '@trpc/client';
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
  | { state: 'recovering'; minutes: number }
  | { state: 'error'; error: unknown; signOutMarker?: string; verifyingSignOut?: boolean };
type Snapshot = Status & {
  account?: Account;
  scope: ApiScope;
  revision: number;
  notice?: string;
  connectionProblem?: boolean;
};
type AuthIntent = { kind: 'sign-in' | 'sign-up'; email: string } | { kind: 'sign-out' };

const requestTimeout = 30_000;
const lockRetryDelay = 200;
// The API receive limit (15 s) and request deadline (20 s), plus CloudFront's
// connection attempts (3 × 10 s) and origin read timeout (60 s), total 125 s.
// They cover different steps and do not prove a maximum duration. Releasing
// the exclusive lock is the fence: closing the page cancels its normal fetch,
// and an open writer aborts its fetch before releasing the lock. The wall-clock
// wait is an extra margin for cancellation while the response was arriving.
const abandonedDispatchWait = 150_000;
type Phase = 'start' | 'dispatched' | 'signing-out' | 'settled';
type Fence = { stamp: string | null; phase: Phase; sentAt?: number; legacyKeys?: string[] };

function readFence(): Fence | undefined {
  try {
    if (!navigator.locks) return undefined;
    const stamp = localStorage.getItem(channelName);
    const legacyKeys = Object.keys(localStorage).filter((key) => key.startsWith(pendingPrefix));
    if (legacyKeys.length) return { stamp, phase: 'dispatched', legacyKeys };
    if (stamp === null) return { stamp, phase: 'settled' };
    const entry =
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:(?:(start|signing-out|settled)|dispatched:(\d+))$/.exec(
        stamp,
      );
    const phase = entry?.[1];
    if (phase === 'start' || phase === 'signing-out' || phase === 'settled') {
      return { stamp, phase };
    }
    const sentAt = Number(entry?.[2]);
    return {
      stamp,
      phase: 'dispatched',
      sentAt: Number.isSafeInteger(sentAt) ? sentAt : undefined,
    };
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
  let checkResult: Promise<boolean> | undefined;
  let passiveFailures = 0;
  let retry: number | undefined;
  let writing: AbortController | undefined;
  let changing = false;
  let documentLifetime = new AbortController();
  let intent: AuthIntent | undefined;
  let sessionProblem: { userId: string; message: string } | undefined;
  let version = 0;
  let lifetime = new AbortController();
  let observed = readFence()?.stamp;
  let snapshot: Snapshot = { state: 'checking', scope: newScope(), revision: 0 };

  function record(stamp: string, legacyKeys?: string[]) {
    try {
      localStorage.setItem(channelName, stamp);
      if (localStorage.getItem(channelName) !== stamp) throw new Error('Session marker not saved');
      for (const key of legacyKeys ?? []) localStorage.removeItem(key);
    } catch {
      throw new SessionFenceError('unavailable');
    }
    try {
      channel?.postMessage('changed');
    } catch {
      // Notifications are hints. Every acceptance reads the marker under the lock.
    }
    return stamp;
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
          if (
            started !== version ||
            snapshot.scope !== scope ||
            !snapshot.account ||
            snapshot.state !== 'ready'
          ) {
            throw abort();
          }
        }
        assertCurrent();
        const accountId = snapshot.account?.user.id;
        if (accountId === undefined) throw abort();
        const signal = lifetime.signal;
        return {
          accountId,
          signal,
          assertCurrent,
          async confirmCurrent() {
            const pending = checkResult;
            await navigator.locks.request(channelName, { mode: 'shared', signal }, assertCurrent);
            // Verification can finish while this request waits for the lock.
            // Keep its outcome through both dispatch and reply acceptance.
            const verification = pending ?? checkResult;
            const success = verification ? await verification : true;
            assertCurrent();
            if (!success || passiveFailures) throw new ConnectionError();
          },
        };
      },
      (failure) => {
        if (snapshot.scope !== scope) return;
        if (failure.status === 401 && failure.reason === 'signed_out') {
          cancelCheck();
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
          cancelCheck();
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
    if (snapshot.account) pauseRequests();
    show(status);
  }

  function show(status: Status) {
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
    passiveFailures = 0;
    snapshot = { ...status, account, notice, scope: newScope(), revision: version };
    notify();
  }

  function cancelCheck() {
    const operation = checking;
    checking = undefined;
    checkResult = undefined;
    operation?.abort();
  }

  function check() {
    if (changing || documentLifetime.signal.aborted) return;
    const initial = readFence();
    if (
      !initial ||
      initial.stamp !== observed ||
      (initial.phase !== 'settled' &&
        (snapshot.state === 'ready' || snapshot.state === 'signed-out'))
    ) {
      cancelCheck();
      observed = initial?.stamp;
      discard({ state: 'checking' });
    }
    if (!initial) {
      show({ state: 'error', error: new SessionFenceError('unavailable') });
      return;
    }
    if (!checking) {
      const operation = new AbortController();
      checking = operation;
      checkResult = verifySession(operation, initial);
    }
    return checkResult;
  }

  async function verifySession(operation: AbortController, initial: Fence) {
    window.clearTimeout(retry);
    const passivePublic = snapshot.state === 'signed-out' && initial.phase === 'settled';
    const passivePrivate = snapshot.state === 'ready' && initial.phase === 'settled';
    const signOutRecovery =
      snapshot.state === 'error' &&
      snapshot.signOutMarker === initial.stamp &&
      snapshot.signOutMarker
        ? snapshot
        : undefined;
    if (signOutRecovery) {
      show({ ...signOutRecovery, verifyingSignOut: true });
    } else if (!passivePublic && !passivePrivate) {
      pause({ state: initial.phase === 'settled' ? 'checking' : 'changing' });
    }
    let signOutMarker = signOutRecovery?.signOutMarker;
    const timeout = window.setTimeout(() => operation.abort(), requestTimeout);
    let lockResponded = false;
    try {
      const result = await navigator.locks.request(
        channelName,
        passivePrivate ? { signal: operation.signal } : { ifAvailable: true },
        async (lock) => {
          lockResponded = true;
          if (!lock) return;
          operation.signal.throwIfAborted();
          const fence = readFence();
          if (!fence) throw new SessionFenceError('unavailable');
          if (
            fence.stamp !== observed ||
            (fence.phase !== 'settled' && (snapshot.account || snapshot.state === 'signed-out'))
          ) {
            observed = fence.stamp;
            discard({ state: 'checking' });
          }
          if (fence.phase === 'dispatched') {
            const now = Date.now();
            const { sentAt } = fence;
            if (sentAt === undefined || sentAt > now) {
              record(`${crypto.randomUUID()}:dispatched:${now}`, fence.legacyKeys);
              return { delay: abandonedDispatchWait };
            }
            const delay = abandonedDispatchWait - (now - sentAt);
            if (delay > 0) return { delay };
          }
          if (fence.phase === 'signing-out') signOutMarker = fence.stamp ?? undefined;
          const reply = await api.auth.me.query(undefined, { signal: operation.signal });
          operation.signal.throwIfAborted();
          const current = readFence();
          if (
            !current ||
            current.stamp !== fence.stamp ||
            current.phase !== fence.phase ||
            current.sentAt !== fence.sentAt
          ) {
            throw new SessionFenceError('unavailable');
          }
          const account = verified(reply);
          // Sign-out cannot set a cookie. A null account confirms revocation.
          if (fence.phase === 'signing-out' && reply.user !== null)
            throw new SessionFenceError('unsettled');
          const stamp =
            fence.phase === 'settled' ? fence.stamp : record(`${crypto.randomUUID()}:settled`);
          return { account, stamp };
        },
      );
      if (checking !== operation) return false;
      if (!result) {
        const current = readFence();
        if (
          !current ||
          current.stamp !== observed ||
          (passivePublic && current.phase !== 'settled')
        ) {
          discard({ state: 'changing' });
        } else if (!passivePublic && !signOutRecovery) {
          show({ state: 'changing' });
        }
        retry = window.setTimeout(() => void check(), lockRetryDelay);
        return false;
      }
      if ('delay' in result && result.delay !== undefined) {
        pause({ state: 'recovering', minutes: Math.ceil(result.delay / 60_000) });
        retry = window.setTimeout(() => void check(), result.delay % 60_000 || 60_000);
        return false;
      }
      const current = readFence();
      if (!current || result.stamp !== current.stamp || current.phase !== 'settled') {
        discard({ state: 'checking' });
        retry = window.setTimeout(() => void check(), 0);
        return false;
      }
      const { account } = result;
      if (observed !== result.stamp) {
        observed = result.stamp;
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
      passiveFailures = 0;
      if (!account) {
        if (snapshot.state !== 'signed-out') discard({ state: 'signed-out' });
      } else if (previous?.user.id === account.user.id) {
        // A sign-out queued behind this passive check already covered the page.
        if (!passivePrivate || snapshot.state === 'ready') {
          snapshot = { ...snapshot, state: 'ready', account, notice, connectionProblem: false };
          notify();
        }
      } else {
        discard({ state: 'ready' }, account, notice);
      }
      return true;
    } catch (error) {
      if (checking !== operation) return false;
      const current = readFence();
      if (
        passivePrivate &&
        current?.phase === 'settled' &&
        current.stamp === initial.stamp &&
        (snapshot.state === 'checking' ||
          (snapshot.state === 'ready' &&
            (operation.signal.aborted || (lockResponded && !(error instanceof SessionFenceError)))))
      ) {
        if (++passiveFailures === 2 && snapshot.state === 'ready') {
          snapshot = { ...snapshot, connectionProblem: true };
          notify();
        }
      } else {
        if (
          !current ||
          current.stamp !== observed ||
          (passivePrivate && current.phase !== 'settled')
        ) {
          discard({ state: 'checking' });
        }
        pause({
          state: 'error',
          signOutMarker: current?.stamp === signOutMarker ? signOutMarker : undefined,
          error: operation.signal.aborted
            ? new ConnectionError()
            : lockResponded
              ? error
              : new SessionFenceError('unavailable'),
        });
      }
      return false;
    } finally {
      window.clearTimeout(timeout);
      if (checking === operation) {
        checking = undefined;
        checkResult = undefined;
      }
    }
  }

  function matchesIntent(expected: AuthIntent, account?: Account) {
    return expected.kind === 'sign-out'
      ? !account
      : account?.user.email.toLowerCase() === expected.email.toLowerCase();
  }

  async function dispatchWrite(
    id: string | undefined,
    reserved: string,
    expected: AuthIntent,
    hadAccount: boolean,
    action: (client: Api) => Promise<boolean>,
    operation: AbortController,
  ) {
    let sent: string;
    const writer = createApi(undefined, undefined, {
      signal: operation.signal,
      beforeFetch() {
        operation.signal.throwIfAborted();
        const current = readFence();
        if (!current) throw new SessionFenceError('unavailable');
        if (
          current.stamp !== reserved ||
          current.phase !== (id === undefined ? 'signing-out' : 'start')
        ) {
          throw new SessionFenceError('superseded');
        }
        sent =
          id === undefined
            ? reserved
            : record(
                expected.kind === 'sign-out'
                  ? `${id}:signing-out`
                  : `${id}:dispatched:${Date.now()}`,
              );
      },
      onHeaders(response) {
        operation.signal.throwIfAborted();
        const current = readFence();
        if (!current || current.stamp !== sent || current.legacyKeys?.length) {
          throw new SessionFenceError('unavailable');
        }
        // A recovery sign-out is settled only by auth.me.
        if (id === undefined) return;
        // Final headers settle the cookie change. A gateway can send its own
        // response while an origin write can still revoke the previous session.
        const requestId = response.headers.get('x-request-id') ?? '';
        const fromApi = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId);
        if ((hadAccount || expected.kind === 'sign-out') && !fromApi) return;
        record(`${id}:settled`);
      },
    });
    try {
      if (!(await action(writer))) throw new Error('Invalid authentication response');
    } finally {
      operation.abort();
    }
  }

  async function change(
    expected: AuthIntent,
    action: (client: Api) => Promise<boolean>,
    interruptedSignOut?: string,
  ) {
    if (changing || documentLifetime.signal.aborted) return;
    const stamp = interruptedSignOut ?? observed;
    const phase = interruptedSignOut === undefined ? 'settled' : 'signing-out';
    const previousAccount = snapshot.account?.user.id;
    const previousState = snapshot.state;
    const documentSignal = documentLifetime.signal;
    const coveredForSignOut =
      expected.kind === 'sign-out' && checkResult !== undefined && previousState === 'ready';
    if (coveredForSignOut) pause({ state: 'checking' });
    while (checkResult || (expected.kind !== 'sign-out' && document.visibilityState === 'hidden')) {
      if (changing || documentSignal.aborted) throw new SessionFenceError('superseded');
      if (expected.kind !== 'sign-out' && document.visibilityState === 'hidden') {
        await waitForForeground(documentSignal);
      } else {
        await checkResult;
      }
    }
    const sameState =
      snapshot.state === previousState || (coveredForSignOut && snapshot.state === 'checking');
    if (
      changing ||
      documentSignal.aborted ||
      (interruptedSignOut === undefined &&
        (!sameState || snapshot.account?.user.id !== previousAccount))
    ) {
      throw new SessionFenceError('superseded');
    }
    const fence = readFence();
    if (!fence || fence.stamp !== stamp || fence.phase !== phase) {
      await check();
      throw new SessionFenceError(fence ? 'superseded' : 'unavailable');
    }
    const hadAccount = Boolean(snapshot.account);
    changing = true;
    sessionProblem = undefined;
    intent = expected;
    discard({ state: 'changing' });
    const operation = new AbortController();
    writing = operation;
    const timeout = window.setTimeout(() => operation.abort(), requestTimeout);
    let failure: { error: unknown } | undefined;
    try {
      if (interruptedSignOut !== undefined) {
        await navigator.locks.request(channelName, { signal: operation.signal }, () =>
          dispatchWrite(undefined, interruptedSignOut, expected, hadAccount, action, operation),
        );
      } else {
        const { dispatch } = await navigator.locks.request(
          channelName,
          { signal: operation.signal },
          () => {
            operation.signal.throwIfAborted();
            const current = readFence();
            if (!current) throw new SessionFenceError('unavailable');
            if (current.phase !== 'settled' || current.stamp !== fence.stamp) {
              throw new SessionFenceError('superseded');
            }
            const id = crypto.randomUUID();
            const reserved = record(`${id}:start`);
            // Queue dispatch before releasing the reservation lock so ordinary checks
            // cannot take its place. Check the reservation even if this tab was paused.
            const dispatch = navigator.locks
              .request(channelName, { signal: operation.signal }, () =>
                dispatchWrite(id, reserved, expected, hadAccount, action, operation),
              )
              .then(
                () => undefined,
                (error: unknown) => ({ error }),
              );
            return { dispatch };
          },
        );
        failure = await dispatch;
      }
    } catch (error) {
      failure = { error };
    } finally {
      operation.abort();
      window.clearTimeout(timeout);
      writing = undefined;
      changing = false;
      await check();
    }

    const cause = failure?.error instanceof TRPCClientError ? failure.error.cause : failure?.error;
    if (cause instanceof SessionFenceError && cause.kind === 'superseded') throw cause;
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
    async check() {
      await check();
    },
    connect() {
      const onReturn = () => {
        if (document.visibilityState === 'hidden') return;
        if (documentLifetime.signal.aborted) documentLifetime = new AbortController();
        void check();
      };
      let reconnectCheck: typeof checkResult;
      const onOnline = () => {
        if (document.visibilityState === 'hidden') return;
        const inFlight = checkResult;
        const joined = check();
        if (!joined || joined !== inFlight || reconnectCheck === joined) return;
        reconnectCheck = joined;
        void joined.then((success) => {
          if (reconnectCheck !== joined) return;
          reconnectCheck = undefined;
          if (!success && !checkResult && document.visibilityState !== 'hidden') void check();
        });
      };
      const onPageHide = () => {
        reconnectCheck = undefined;
        writing?.abort();
        documentLifetime.abort();
        window.clearTimeout(retry);
        cancelCheck();
        if (snapshot.state !== 'signed-out') pause({ state: 'suspended' });
      };
      const onChange = () => {
        // Rendered content is covered on notification delivery. A paused tab
        // can receive it late, so reply acceptance also checks the lock and marker.
        cancelCheck();
        if (snapshot.state === 'ready') pause({ state: 'checking' });
        void check();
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
        if (event.persisted && snapshot.state === 'ready') pause({ state: 'suspended' });
        if (event.persisted || documentLifetime.signal.aborted) {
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
      window.addEventListener('online', onOnline);
      window.addEventListener('storage', onStorage);
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('pageshow', onRestore);
      window.addEventListener('popstate', onReturn);
      document.addEventListener('visibilitychange', onReturn);
      const poll = window.setInterval(() => {
        if (
          document.visibilityState !== 'hidden' &&
          (snapshot.state === 'ready' ||
            snapshot.state === 'signed-out' ||
            readFence()?.phase === 'signing-out')
        ) {
          void check();
        }
      }, 60_000);
      onReturn();
      return () => {
        window.clearInterval(poll);
        channel?.close();
        channel = undefined;
        window.removeEventListener('focus', onReturn);
        window.removeEventListener('online', onOnline);
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onRestore);
        window.removeEventListener('popstate', onReturn);
        document.removeEventListener('visibilitychange', onReturn);
        onPageHide();
      };
    },
    signIn(input: Parameters<Api['auth']['signIn']['mutate']>[0]) {
      return change(
        { kind: 'sign-in', email: input.email },
        async (client) => (await client.auth.signIn.mutate(input)).user?.role === SITE,
      );
    },
    signUp(input: Parameters<Api['auth']['signUp']['mutate']>[0]) {
      return change(
        { kind: 'sign-up', email: input.email },
        async (client) => (await client.auth.signUp.mutate(input)).user?.role === SITE,
      );
    },
    signOut() {
      return change({ kind: 'sign-out' }, revoke);
    },
    finishSignOut(marker: string) {
      return change({ kind: 'sign-out' }, revoke, marker);
    },
  };
}

function waitForForeground(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const resume = () => {
      if (!signal.aborted && document.visibilityState === 'hidden') return;
      document.removeEventListener('visibilitychange', resume);
      signal.removeEventListener('abort', resume);
      resolve();
    };
    document.addEventListener('visibilitychange', resume);
    signal.addEventListener('abort', resume, { once: true });
  });
}

async function revoke(client: Api) {
  return (await client.auth.signOut.mutate()).ok === true;
}

export type Session = ReturnType<typeof createSession>;

export function useSession(session: Session) {
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}
