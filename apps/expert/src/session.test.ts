// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createSession, type Session } from './session';
import { combineSignals, type ApiScope } from './trpc';
import { account, installLocks, wireReply } from './test/network';
import { SITE } from './site';

function deferred<T>() {
  let fail: (reason: unknown) => void = () => {
    throw new Error('Test promise has no rejecter');
  };
  let complete: (value: T) => void = () => {
    throw new Error('Test promise has no resolver');
  };
  const promise = new Promise<T>((resolve, reject) => {
    complete = resolve;
    fail = reject;
  });
  return { promise, resolve: complete, reject: fail };
}

function reached(session: Session, state: ReturnType<Session['getSnapshot']>['state']) {
  if (session.getSnapshot().state === state) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const disconnect = session.subscribe(() => {
      if (session.getSnapshot().state !== state) return;
      disconnect();
      resolve();
    });
  });
}

const fileId = 'ba8a4ae0-ab77-45ae-81a0-c238c5fb11af';
const file: Awaited<ReturnType<ApiScope['rpc']['files']['confirmUpload']['mutate']>> = {
  fileId,
};

function bodyGate() {
  const headers = deferred<void>();
  const body = deferred<typeof file>();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      headers.resolve();
      const data = await body.promise;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ result: { data } })));
      controller.close();
    },
  });
  return { headers, body, response: new Response(stream) };
}

class Channel extends EventTarget {
  static live = new Set<Channel>();

  constructor(private readonly name: string) {
    super();
    Channel.live.add(this);
  }

  postMessage(data: unknown) {
    for (const target of Channel.live) {
      if (target !== this && target.name === this.name) {
        const message = structuredClone(data);
        setTimeout(() => {
          if (Channel.live.has(target)) {
            target.dispatchEvent(new MessageEvent('message', { data: message }));
          }
        }, 0);
      }
    }
  }

  close() {
    Channel.live.delete(this);
  }
}

const channelName = `aptura:${SITE}:session-change`;

it.each(['read fails', 'write fails', 'locks unavailable', 'working'])(
  'rejects an old private reply before a delayed broadcast (%s)',
  async (mode) => {
    vi.stubGlobal('BroadcastChannel', Channel);
    const delayed = bodyGate();
    const writeStarted = deferred<void>();
    const writeReply = deferred<Response>();
    let signedOut = false;
    const fetch = vi.fn((url: string) => {
      if (url.endsWith('/auth.me')) {
        return Promise.resolve(
          Response.json({ result: { data: { user: signedOut ? null : account } } }),
        );
      }
      if (url.endsWith('/auth.signOut')) {
        writeStarted.resolve();
        return writeReply.promise;
      }
      return Promise.resolve(delayed.response);
    });
    vi.stubGlobal('fetch', fetch);
    const reader = createSession();
    const writer = createSession();
    const disconnect = [reader.connect(), writer.connect()];
    try {
      await Promise.all([reached(reader, 'ready'), reached(writer, 'ready')]);
      const old = reader.getSnapshot().scope;
      const reply = old.queryClient
        .fetchQuery(
          old.query(['private'], (rpc, signal) =>
            rpc.files.confirmUpload.mutate({ fileId }, { signal }),
          ),
        )
        .catch(() => undefined);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
      if (mode === 'read fails') {
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
          throw new DOMException('Storage denied', 'SecurityError');
        });
      }
      if (mode === 'write fails') {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new DOMException('Storage denied', 'SecurityError');
        });
      }
      if (mode === 'locks unavailable') installLocks(false);
      const write = writer.signOut().catch(() => undefined);
      if (mode === 'working') {
        await writeStarted.promise;
        signedOut = true;
      }
      delayed.body.resolve(file);
      if (mode === 'working' || mode === 'read fails' || mode === 'locks unavailable') {
        expect(await reply).toBeUndefined();
        expect(old.queryClient.getQueryData(['private'])).toBeUndefined();
      }
      writeReply.resolve(wireReply('auth.signOut', { data: { ok: true } }));
      await write;
      if (mode !== 'working') {
        expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.signOut'))).toHaveLength(0);
      }
      if (mode === 'working') await reached(reader, 'signed-out');
    } finally {
      delayed.body.resolve(file);
      writeReply.resolve(new Response());
      disconnect.forEach((close) => close());
    }
  },
);

it('reverifies an abandoned start once the exclusive writer lock is free', async () => {
  const held = deferred<void>();
  const locked = deferred<void>();
  const writer = navigator.locks.request(channelName, async () => {
    localStorage.setItem(channelName, `${crypto.randomUUID()}:start`);
    locked.resolve();
    await held.promise;
  });
  await locked.promise;
  const fetch = vi.fn(() =>
    Promise.resolve(Response.json({ result: { data: { user: account } } })),
  );
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  const disconnect = session.connect();
  try {
    await vi.waitFor(() => expect(session.getSnapshot().state).toBe('changing'));
    expect(fetch).not.toHaveBeenCalled();
    held.resolve();
    await writer;
    await vi.waitFor(() => expect(session.getSnapshot().state).toBe('ready'));
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    held.resolve();
    disconnect();
  }
});

const recoveryDelay = 150_000;
const epoch = Date.UTC(2026, 11, 1);
const otherAccount = {
  ...account,
  id: 'e5ebaca8-e4ce-4df1-9c71-120b262f0d2f',
  fullName: 'Taylor Example',
  email: 'taylor@example.test',
};

function timedDispatch(sentAt = Date.now()) {
  return `${crypto.randomUUID()}:dispatched:${sentAt}`;
}

it.each([account, null])('waits across a restart and verifies %o at the deadline', async (user) => {
  vi.useFakeTimers({ now: epoch });
  const stamp = timedDispatch();
  localStorage.setItem(channelName, stamp);
  const fetch = vi.fn(() => Promise.resolve(wireReply('auth.me', { data: { user } })));
  vi.stubGlobal('fetch', fetch);
  const first = createSession();
  const closeFirst = first.connect();
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.getSnapshot().state).toBe('recovering');
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem(channelName)).toBe(stamp);
  } finally {
    closeFirst();
    vi.useRealTimers();
  }

  vi.useFakeTimers({ now: epoch + 60_000 });
  const restarted = createSession();
  const closeRestarted = restarted.connect();
  try {
    await vi.advanceTimersByTimeAsync(89_999);
    expect(restarted.getSnapshot().state).toBe('recovering');
    expect(restarted.getSnapshot().account).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    const done = reached(restarted, user ? 'ready' : 'signed-out');
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(restarted.getSnapshot().account?.user).toEqual(user ?? undefined);
    expect(localStorage.getItem(channelName)).toMatch(/:settled$/);
  } finally {
    closeRestarted();
    vi.useRealTimers();
  }
});

it.each(['missing', 'invalid', 'future', 'old generation', 'old pending key'])(
  'starts and persists a full wait for a %s dispatch time',
  async (format) => {
    vi.useFakeTimers({ now: epoch });
    const id = crypto.randomUUID();
    const legacyKey = `${channelName}:${id}`;
    if (format === 'old pending key') localStorage.setItem(legacyKey, 'pending');
    else {
      const stamp =
        format === 'missing'
          ? `${id}:dispatched`
          : format === 'invalid'
            ? `${id}:dispatched:NaN`
            : format === 'future'
              ? timedDispatch(epoch + 1000)
              : id;
      localStorage.setItem(channelName, stamp);
    }
    const fetch = vi.fn(() => Promise.resolve(wireReply('auth.me', { data: { user: null } })));
    vi.stubGlobal('fetch', fetch);
    const session = createSession();
    try {
      await session.check();
      expect(session.getSnapshot().state).toBe('recovering');
      expect(localStorage.getItem(channelName)).toMatch(new RegExp(`:dispatched:${epoch}$`));
      expect(localStorage.getItem(legacyKey)).toBeNull();
      await vi.advanceTimersByTimeAsync(recoveryDelay - 1);
      expect(fetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(session.getSnapshot().state).toBe('signed-out');
    } finally {
      vi.useRealTimers();
    }
  },
);

it('does not recover an expired dispatch until the writer releases its lock', async () => {
  vi.useFakeTimers({ now: epoch });
  const held = deferred<void>();
  const locked = deferred<void>();
  const writer = navigator.locks.request(channelName, async () => {
    localStorage.setItem(channelName, timedDispatch());
    locked.resolve();
    await held.promise;
  });
  await locked.promise;
  const fetch = vi.fn(() => Promise.resolve(wireReply('auth.me', { data: { user: null } })));
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  const disconnect = session.connect();
  try {
    await vi.advanceTimersByTimeAsync(recoveryDelay + 1_000);
    expect(session.getSnapshot().state).toBe('changing');
    expect(fetch).not.toHaveBeenCalled();
    held.resolve();
    await writer;
    await vi.advanceTimersByTimeAsync(200);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().state).toBe('signed-out');
  } finally {
    held.resolve();
    disconnect();
    vi.useRealTimers();
  }
});

it('only lets one tab reconcile an expired dispatch at a time', async () => {
  vi.useFakeTimers({ now: epoch });
  const stamp = timedDispatch(epoch - recoveryDelay);
  localStorage.setItem(channelName, stamp);
  const me = deferred<Response>();
  const fetch = vi
    .fn()
    .mockImplementationOnce(() => me.promise)
    .mockImplementation(() =>
      Promise.resolve(wireReply('auth.me', { data: { user: otherAccount } })),
    );
  vi.stubGlobal('fetch', fetch);
  const first = createSession();
  const second = createSession();
  const close = [first.connect(), second.connect()];
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(channelName)).toBe(stamp);
    me.resolve(wireReply('auth.me', { data: { user: otherAccount } }));
    await vi.advanceTimersByTimeAsync(200);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(first.getSnapshot().account?.user).toEqual(otherAccount);
    expect(second.getSnapshot().account?.user).toEqual(otherAccount);
    expect(localStorage.getItem(channelName)).toMatch(/:settled$/);
  } finally {
    me.resolve(new Response());
    close.forEach((disconnect) => disconnect());
    vi.useRealTimers();
  }
});

it('rechecks the marker instead of settling a newer dispatch at the first deadline', async () => {
  vi.useFakeTimers({ now: epoch });
  localStorage.setItem(channelName, timedDispatch());
  const fetch = vi.fn(() =>
    Promise.resolve(wireReply('auth.me', { data: { user: otherAccount } })),
  );
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  const disconnect = session.connect();
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    const newer = timedDispatch();
    await navigator.locks.request(channelName, () => localStorage.setItem(channelName, newer));
    await vi.advanceTimersByTimeAsync(recoveryDelay - 60_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem(channelName)).toBe(newer);
    expect(session.getSnapshot().state).toBe('recovering');
    expect(session.getSnapshot().account).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().account?.user).toEqual(otherAccount);
  } finally {
    disconnect();
    vi.useRealTimers();
  }
});

it('reads the marker again once the recovery lock is granted', async () => {
  vi.useFakeTimers({ now: epoch });
  localStorage.setItem(channelName, `${crypto.randomUUID()}:settled`);
  const fetch = vi.fn(() => Promise.resolve(wireReply('auth.me', { data: { user: null } })));
  vi.stubGlobal('fetch', fetch);
  const locks = navigator.locks;
  const request = locks.request;
  const resume = deferred<void>();
  const intercept: typeof request = (name, options, callback?) =>
    resume.promise.then(() => Reflect.apply(request, locks, [name, options, callback]));
  vi.spyOn(locks, 'request').mockImplementationOnce(intercept);
  const session = createSession();
  const checking = session.check();
  try {
    const newer = timedDispatch();
    await locks.request(channelName, () => localStorage.setItem(channelName, newer));
    resume.resolve();
    await checking;
    expect(localStorage.getItem(channelName)).toBe(newer);
    expect(fetch).not.toHaveBeenCalled();
    expect(session.getSnapshot().state).toBe('recovering');
    await vi.advanceTimersByTimeAsync(recoveryDelay);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().state).toBe('signed-out');
  } finally {
    resume.resolve();
    vi.useRealTimers();
  }
});

it.each(['connection failure', 'invalid reply'])(
  'keeps the expired marker after %s and allows a definite retry',
  async (failure) => {
    const stamp = timedDispatch(Date.now() - recoveryDelay);
    localStorage.setItem(channelName, stamp);
    const fetch = vi
      .fn()
      .mockImplementationOnce(() => {
        if (failure === 'connection failure') return Promise.reject(new TypeError('offline'));
        return Promise.resolve(Response.json({ result: { data: { user: false } } }));
      })
      .mockResolvedValueOnce(wireReply('auth.me', { data: { user: otherAccount } }));
    vi.stubGlobal('fetch', fetch);
    const session = createSession();
    await session.check();
    expect(session.getSnapshot().state).toBe('error');
    expect(session.getSnapshot().account).toBeUndefined();
    expect(localStorage.getItem(channelName)).toBe(stamp);
    await session.check();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(session.getSnapshot().account?.user).toEqual(otherAccount);
    expect(localStorage.getItem(channelName)).toMatch(/:settled$/);
  },
);

it.each(['before reservation', 'before dispatch'])(
  'blocks a stale sign-in paused %s while another tab signs in',
  async (pauseAt) => {
    const fetch = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/auth.signIn')) {
        user =
          init?.body === JSON.stringify({ email: otherAccount.email, password: 'demo password' })
            ? otherAccount
            : account;
        return Promise.resolve(wireReply('auth.signIn', { data: { user } }));
      }
      return Promise.resolve(wireReply('auth.me', { data: { user } }));
    });
    let user: typeof account | null = null;
    vi.stubGlobal('fetch', fetch);
    const first = createSession();
    const second = createSession();
    await first.check();
    const resume = deferred<void>();
    const reserved = deferred<void>();
    let pauseFirstDispatch = true;
    const locks = navigator.locks;
    const request = locks.request;
    const intercept: typeof request = (name, options, callback?) => {
      if (
        pauseFirstDispatch &&
        (pauseAt === 'before reservation' || localStorage.getItem(channelName)?.endsWith(':start'))
      ) {
        pauseFirstDispatch = false;
        reserved.resolve();
        return resume.promise.then(() => Reflect.apply(request, locks, [name, options, callback]));
      }
      return Reflect.apply(request, locks, [name, options, callback]);
    };
    vi.spyOn(locks, 'request').mockImplementation(intercept);
    const firstResult = first
      .signIn({ email: account.email, password: 'demo password' })
      .catch((error: unknown) => error);
    try {
      const paused = await Promise.race([
        reserved.promise.then(() => true),
        firstResult.then(() => false),
      ]);
      expect(paused).toBe(true);
      await locks.request(channelName, () => undefined);
      await second.check();
      await second.signIn({ email: otherAccount.email, password: 'demo password' });
      const settled = localStorage.getItem(channelName);
      resume.resolve();
      expect(await firstResult).toBeInstanceOf(Error);
      expect(localStorage.getItem(channelName)).toBe(settled);
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.signIn'))).toHaveLength(1);
      expect(first.getSnapshot().account?.user).toEqual(otherAccount);
      expect(second.getSnapshot().account?.user).toEqual(otherAccount);
    } finally {
      resume.resolve();
      await firstResult;
    }
  },
);

it.each(['pagehide', 'timeout', 'network failure'])(
  'aborts the fetch before releasing the writer lock after %s',
  async (ending) => {
    vi.useFakeTimers({ now: epoch });
    const started = deferred<AbortSignal>();
    const failed = deferred<Response>();
    const fetch = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/auth.me'))
        return Promise.resolve(wireReply('auth.me', { data: { user: null } }));
      if (!init?.signal) throw new Error('Auth dispatch needs an abort signal');
      const signal = init.signal;
      started.resolve(signal);
      signal.addEventListener('abort', () => failed.reject(signal.reason), { once: true });
      return failed.promise;
    });
    vi.stubGlobal('fetch', fetch);
    const session = createSession();
    const close = session.connect();
    try {
      await vi.advanceTimersByTimeAsync(0);
      const change = session
        .signIn({ email: account.email, password: 'demo password' })
        .catch(() => undefined);
      const signal = await started.promise;
      const locked = navigator.locks.request(channelName, () => expect(signal.aborted).toBe(true));
      // Attach immediately because the lock callback can fail before we await it.
      const observedRelease = locked.then(
        () => undefined,
        (error: unknown) => error,
      );
      if (ending === 'pagehide') {
        window.dispatchEvent(new Event('pagehide'));
        expect(signal.aborted).toBe(true);
      } else if (ending === 'timeout') {
        await vi.advanceTimersByTimeAsync(30_000);
      } else {
        failed.reject(new TypeError('offline'));
      }
      await change;
      expect(await observedRelease).toBeUndefined();
      expect(localStorage.getItem(channelName)).toMatch(/:dispatched:\d+$/);
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.me'))).toHaveLength(1);
    } finally {
      failed.resolve(new Response());
      close();
      vi.useRealTimers();
    }
  },
);

it.each(['signIn', 'signUp', 'signOut'] as const)(
  'keeps the %s lock through slow headers and the response body without showing recovery',
  async (method) => {
    vi.useFakeTimers({ now: epoch });
    const procedure = `auth.${method}`;
    let user: typeof account | null = method === 'signOut' ? account : null;
    const nextUser = user ? null : account;
    const header = deferred<Response>();
    const body = deferred<void>();
    const started = deferred<void>();
    const fetch = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith(`/${procedure}`)) {
        expect(init?.keepalive).not.toBe(true);
        started.resolve();
        return header.promise;
      }
      return Promise.resolve(wireReply('auth.me', { data: { user } }));
    });
    vi.stubGlobal('fetch', fetch);
    const writer = createSession();
    const reader = createSession();
    const close = [writer.connect(), reader.connect()];
    try {
      await vi.advanceTimersByTimeAsync(200);
      const input = { email: account.email, password: 'demo password' };
      const writerAction =
        method === 'signOut'
          ? () => writer.signOut()
          : method === 'signUp'
            ? () =>
                writer.signUp({
                  ...input,
                  fullName: account.fullName,
                  termsVersion: 'terms_2026_12_draft_1',
                  privacyVersion: 'privacy_2026_12_draft_1',
                })
            : () => writer.signIn(input);
      const change = writerAction();
      await started.promise;
      await reader.check();
      expect(reader.getSnapshot().state).toBe('changing');
      expect(reader.getSnapshot().account).toBeUndefined();
      const calls = fetch.mock.calls.length;
      const response = wireReply(procedure, {
        data: method === 'signOut' ? { ok: true } : { user: nextUser },
      });
      const json = response.json.bind(response);
      vi.spyOn(response, 'json').mockImplementation(async () => {
        await body.promise;
        return json();
      });
      user = nextUser;
      header.resolve(response);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetch).toHaveBeenCalledTimes(calls);
      expect(reader.getSnapshot().state).toBe('changing');
      expect(writer.getSnapshot().state).toBe('changing');
      body.resolve();
      await change;
      await vi.advanceTimersByTimeAsync(200);
      expect(reader.getSnapshot().account?.user).toEqual(nextUser ?? undefined);
      expect(writer.getSnapshot().account?.user).toEqual(nextUser ?? undefined);
    } finally {
      header.resolve(new Response());
      body.resolve();
      close.forEach((disconnect) => disconnect());
      vi.useRealTimers();
    }
  },
);

it('finishes a slow reload without reporting an interrupted sign-in', async () => {
  vi.useFakeTimers({ now: epoch });
  localStorage.setItem(channelName, `${crypto.randomUUID()}:settled`);
  const response = deferred<Response>();
  const fetch = vi.fn(() => response.promise);
  vi.stubGlobal('fetch', fetch);
  const reload = createSession();
  const disconnect = reload.connect();
  try {
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reload.getSnapshot().state).toBe('checking');
    expect(fetch).toHaveBeenCalledTimes(1);
    response.resolve(wireReply('auth.me', { data: { user: account } }));
    await reached(reload, 'ready');
  } finally {
    response.resolve(new Response());
    disconnect();
    vi.useRealTimers();
  }
});

it('reports unavailable coordination when the browser rejects lock requests', async () => {
  vi.spyOn(navigator.locks, 'request').mockRejectedValue(
    new DOMException('Denied', 'SecurityError'),
  );
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  await session.check();
  const status = session.getSnapshot();
  expect(status.state).toBe('error');
  if (status.state !== 'error') throw new Error('Expected an error state');
  expect(status.error).toMatchObject({ kind: 'unavailable' });
  expect(fetch).not.toHaveBeenCalled();
});

it('cancels a late response body and clears the old cache when the account changes', async () => {
  let user: { id: string; role: typeof SITE; email: string; fullName: string } = account;
  const delayed = bodyGate();
  const started = deferred<void>();
  vi.stubGlobal('fetch', (url: string) => {
    if (url.endsWith('/auth.me')) {
      return Promise.resolve(Response.json({ result: { data: { user } } }));
    }
    started.resolve();
    return Promise.resolve(delayed.response);
  });
  const session = createSession();
  const disconnect = session.connect();
  try {
    await reached(session, 'ready');
    const old = session.getSnapshot().scope;
    old.queryClient.setQueryData(['private'], 'cached value');
    const reply = expect(old.rpc.files.confirmUpload.mutate({ fileId })).rejects.toThrow();
    await started.promise;
    await delayed.headers.promise;
    user = { ...account, id: 'e5ebaca8-e4ce-4df1-9c71-120b262f0d2f' };
    await session.check();
    expect(session.getSnapshot().scope).not.toBe(old);
    delayed.body.resolve(file);
    await reply;
    expect(old.queryClient.getQueryData(['private'])).toBeUndefined();
  } finally {
    delayed.body.resolve(file);
    disconnect();
  }
});

it('fails closed on a fresh load without Web Locks', async () => {
  installLocks(false);
  const fetch = vi.fn(() =>
    Promise.resolve(Response.json({ result: { data: { user: account } } })),
  );
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  const disconnect = session.connect();
  try {
    await vi.waitFor(() => expect(session.getSnapshot().state).toBe('error'));
    expect(session.getSnapshot().account).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    disconnect();
  }
});

it('settles an abandoned sign-out after the server confirms revocation', async () => {
  localStorage.setItem(channelName, `${crypto.randomUUID()}:signing-out`);
  let user: typeof account | null = account;
  const fetch = vi.fn((url: string) => {
    if (url.endsWith('/auth.signIn')) user = account;
    return Promise.resolve(Response.json({ result: { data: { user } } }));
  });
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  const disconnect = session.connect();
  try {
    await vi.waitFor(() => expect(session.getSnapshot().state).toBe('error'));
    expect(session.getSnapshot().account).toBeUndefined();
    user = null;
    await session.check();
    expect(session.getSnapshot().state).toBe('signed-out');
    await session.signIn({ email: account.email, password: 'demo password' });
    expect(session.getSnapshot().state).toBe('ready');
    expect(fetch.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual([
      'auth.me',
      'auth.me',
      'auth.signIn',
      'auth.me',
    ]);
  } finally {
    disconnect();
  }
});

it('keeps the session covered after an edge sign-out response until revocation is visible', async () => {
  let signedOut = false;
  const fetch = vi.fn((url: string) => {
    if (url.endsWith('/auth.signOut')) {
      // A gateway response can arrive while the origin is still processing the write.
      return Promise.resolve(new Response('Service unavailable', { status: 503 }));
    }
    return Promise.resolve(
      Response.json({ result: { data: { user: signedOut ? null : account } } }),
    );
  });
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  const disconnect = session.connect();
  try {
    await reached(session, 'ready');
    await expect(session.signOut()).rejects.toThrow();
    expect(session.getSnapshot().state).toBe('error');
    expect(session.getSnapshot().account).toBeUndefined();
    signedOut = true;
    await session.check();
    expect(session.getSnapshot().state).toBe('signed-out');
  } finally {
    disconnect();
  }
});

it('combines either abort source and removes both listeners on completion', () => {
  const first = new AbortController();
  const second = new AbortController();
  const firstRemove = vi.spyOn(first.signal, 'removeEventListener');
  const secondRemove = vi.spyOn(second.signal, 'removeEventListener');
  const resolved = combineSignals(first.signal, second.signal);
  resolved.cleanup();
  expect(firstRemove).toHaveBeenCalledWith('abort', expect.any(Function));
  expect(secondRemove).toHaveBeenCalledWith('abort', expect.any(Function));

  const next = combineSignals(first.signal, second.signal);
  second.abort('cancelled');
  expect(next.signal?.reason).toBe('cancelled');
  expect(combineSignals(first.signal, second.signal).signal?.reason).toBe('cancelled');
  expect(combineSignals(first.signal).signal).toBe(first.signal);
});

it('queues sign-out behind another tab’s healthy verification', async () => {
  let user: typeof account | null = account;
  const verification = deferred<Response>();
  let hold = false;
  const fetch = vi.fn((url: string) => {
    if (url.endsWith('/auth.signOut')) {
      user = null;
      return Promise.resolve(wireReply('auth.signOut', { data: { ok: true } }));
    }
    if (hold) {
      hold = false;
      return verification.promise;
    }
    return Promise.resolve(wireReply('auth.me', { data: { user } }));
  });
  vi.stubGlobal('fetch', fetch);
  const reader = createSession();
  const writer = createSession();
  await reader.check();
  await writer.check();
  hold = true;
  const checking = reader.check();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  const write = writer.signOut();
  const result = write.then(
    () => 'done',
    () => 'failed',
  );
  await expect(
    Promise.race([result, new Promise((resolve) => setTimeout(resolve, 30, 'queued'))]),
  ).resolves.toBe('queued');
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.signOut'))).toHaveLength(0);
  verification.resolve(wireReply('auth.me', { data: { user } }));
  await checking;
  await expect(result).resolves.toBe('done');
  expect(writer.getSnapshot().state).toBe('signed-out');
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.signOut'))).toHaveLength(1);
});

it('never retries a sign-out whose marker changed while waiting for the lock', async () => {
  const stamp = `${crypto.randomUUID()}:signing-out`;
  localStorage.setItem(channelName, stamp);
  const fetch = vi.fn<(url: string) => Promise<Response>>(() =>
    Promise.resolve(wireReply('auth.me', { data: { user: account } })),
  );
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  await session.check();
  const hold = deferred<void>();
  const locked = deferred<void>();
  const lock = navigator.locks.request(channelName, async () => {
    locked.resolve();
    await hold.promise;
    localStorage.setItem(channelName, `${crypto.randomUUID()}:settled`);
  });
  await locked.promise;
  try {
    const completion = expect(session.finishSignOut(stamp)).rejects.toMatchObject({
      kind: 'superseded',
    });
    hold.resolve();
    await lock;
    await completion;
    expect(session.getSnapshot().state).toBe('ready');
    expect(fetch.mock.calls.every(([url]) => url.endsWith('/auth.me'))).toBe(true);
  } finally {
    hold.resolve();
    await lock;
  }
});

it('submits a sign-in requested while a signed-out check is pending', async () => {
  const pending = deferred<Response>();
  let checks = 0;
  let user: typeof account | null = null;
  const fetch = vi.fn((url: string) => {
    if (url.endsWith('/auth.signIn')) {
      user = account;
      return Promise.resolve(wireReply('auth.signIn', { data: { user } }));
    }
    if (++checks === 2) return pending.promise;
    return Promise.resolve(wireReply('auth.me', { data: { user } }));
  });
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  await session.check();
  const checking = session.check();
  await vi.waitFor(() => expect(checks).toBe(2));
  const signingIn = session.signIn({ email: account.email, password: 'demo password' });
  pending.resolve(wireReply('auth.me', { data: { user: null } }));
  await Promise.all([checking, signingIn]);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.signIn'))).toHaveLength(1);
  expect(session.getSnapshot().state).toBe('ready');
});

it('polls a signed-out visible page without covering it', async () => {
  vi.useFakeTimers();
  const pending = deferred<Response>();
  const signedOut = wireReply('auth.me', { data: { user: null } });
  const fetch = vi
    .fn(() => Promise.resolve(signedOut))
    .mockImplementationOnce(async () => signedOut.clone())
    .mockImplementationOnce(() => pending.promise);
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  const disconnect = session.connect();
  try {
    await reached(session, 'signed-out');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(session.getSnapshot().state).toBe('signed-out');
  } finally {
    pending.resolve(signedOut);
    disconnect();
    vi.useRealTimers();
  }
});

it('keeps a newer marker when an interrupted-session check replies', async () => {
  localStorage.setItem(channelName, `${crypto.randomUUID()}:start`);
  const pending = deferred<Response>();
  const fetch = vi.fn(() => pending.promise);
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  const verification = session.check();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const newer = `${crypto.randomUUID()}:signing-out`;
  localStorage.setItem(channelName, newer);
  pending.resolve(wireReply('auth.me', { data: { user: account } }));
  await verification;
  expect(localStorage.getItem(channelName)).toBe(newer);
  expect(session.getSnapshot().account).toBeUndefined();
  expect(session.getSnapshot().state).not.toBe('ready');
});
