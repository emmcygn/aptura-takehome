// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createSession, type Session } from './session';
import { combineSignals } from './trpc';
import { account } from './test/network';
import { SITE } from './site';

function deferred<T>() {
  let complete: (value: T) => void = () => {
    throw new Error('Test promise has no resolver');
  };
  const promise = new Promise<T>((resolve) => {
    complete = resolve;
  });
  return { promise, resolve: complete };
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

function bodyGate() {
  const headers = deferred<void>();
  const body = deferred<object>();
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

  constructor() {
    super();
    Channel.live.add(this);
  }

  postMessage(data: unknown) {
    for (const target of Channel.live) {
      if (target !== this) {
        queueMicrotask(() => target.dispatchEvent(new MessageEvent('message', { data })));
      }
    }
  }

  close() {
    Channel.live.delete(this);
  }
}

it.each([
  { storage: true, channel: false, locks: false },
  { storage: false, channel: true, locks: false },
  { storage: true, channel: true, locks: true },
])(
  'fences between the cookie change and the lost reply ($storage/$channel/$locks)',
  async (mode) => {
    localStorage.clear();
    vi.stubGlobal('BroadcastChannel', mode.channel ? Channel : undefined);
    const lockRequest = vi.fn(
      async (
        _name: string,
        options: object | (() => Promise<unknown>),
        read?: () => Promise<unknown>,
      ) => (typeof options === 'function' ? options() : read?.()),
    );
    const lockProperty = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: mode.locks ? { request: lockRequest } : undefined,
    });
    const storage = mode.storage
      ? undefined
      : vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new DOMException('Storage denied', 'SecurityError');
        });

    const tabA = createSession();
    const tabB = createSession();
    let cookie: typeof account | null = account;
    const privateReply = deferred<Response>();
    const privateStarted = deferred<void>();
    const writeStarted = deferred<void>();
    const writeReply = deferred<Response>();
    let reads = 0;
    const fetch = vi.fn((url: string) => {
      if (url.endsWith('/auth.me')) {
        reads++;
        return Promise.resolve(Response.json({ result: { data: { user: cookie } } }));
      }
      if (url.endsWith('/auth.signOut')) {
        writeStarted.resolve();
        return writeReply.promise;
      }
      privateStarted.resolve();
      return privateReply.promise;
    });
    vi.stubGlobal('fetch', fetch);
    const disconnectA = tabA.connect();
    const disconnectB = tabB.connect();
    try {
      await Promise.all([reached(tabA, 'ready'), reached(tabB, 'ready')]);
      const old = tabB.getSnapshot().scope;
      const request = old.queryClient.fetchQuery(
        old.query(['private'], (rpc, signal) =>
          rpc.matching.rank.query(
            { projectId: 'ba8a4ae0-ab77-45ae-81a0-c238c5fb11af' },
            { signal },
          ),
        ),
      );
      const rejected = request.then(
        () => false,
        () => true,
      );
      await privateStarted.promise;
      const changingInB = reached(tabB, 'changing');
      const write = tabA.signOut();
      await writeStarted.promise;
      cookie = null;
      if (!mode.channel) {
        // Storage propagation may arrive after the old HTTP response.
        privateReply.resolve(Response.json({ result: { data: { old: 'private' } } }));
      }
      await changingInB;
      privateReply.resolve(Response.json({ result: { data: { old: 'private' } } }));
      expect(await rejected).toBe(true);
      await tabB.check();
      await expect(
        old.rpc.files.confirmUpload.mutate({ fileId: 'ba8a4ae0-ab77-45ae-81a0-c238c5fb11af' }),
      ).rejects.toThrow();
      expect(reads).toBe(2);
      expect(old.queryClient.getQueryData(['private'])).toBeUndefined();
      expect(tabB.getSnapshot().account).toBeUndefined();

      // The browser already applied the cookie change, then the response stream failed.
      writeReply.resolve(new Response('{"result":', { status: 200 }));
      await write;
      if (!mode.channel)
        window.dispatchEvent(
          new StorageEvent('storage', { key: 'aptura:' + SITE + ':session-change' }),
        );
      await reached(tabB, 'signed-out');
      expect(reads).toBe(4);
      expect(lockRequest).toHaveBeenCalledTimes(mode.locks ? 5 : 0);
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/auth.signOut'))).toHaveLength(1);
    } finally {
      disconnectA();
      disconnectB();
      storage?.mockRestore();
      if (lockProperty) Object.defineProperty(navigator, 'locks', lockProperty);
      else Reflect.deleteProperty(navigator, 'locks');
      localStorage.clear();
    }
  },
);

it('cancels a late response body and clears the old cache when the session version changes', async () => {
  let sessionVersion = 'first-session';
  const delayed = bodyGate();
  const started = deferred<void>();
  vi.stubGlobal('fetch', (url: string) => {
    if (url.endsWith('/auth.me')) {
      return Promise.resolve(
        Response.json({ result: { data: { user: account, sessionVersion } } }),
      );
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
    const reply = expect(
      old.rpc.files.confirmUpload.mutate({ fileId: 'ba8a4ae0-ab77-45ae-81a0-c238c5fb11af' }),
    ).rejects.toThrow();
    await started.promise;
    await delayed.headers.promise;
    sessionVersion = 'replacement-session';
    await session.check();
    expect(session.getSnapshot().scope).not.toBe(old);
    delayed.body.resolve({ private: 'delayed value' });
    await reply;
    expect(old.queryClient.getQueryData(['private'])).toBeUndefined();
  } finally {
    delayed.body.resolve({});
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
