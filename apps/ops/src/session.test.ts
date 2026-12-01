// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createSession, type Session } from './session';
import { combineSignals, type ApiScope } from './trpc';
import { account, installLocks, wireReply } from './test/network';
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

it('asks the server after an abandoned dispatch and rejects a late account replacement', async () => {
  localStorage.setItem(channelName, `${crypto.randomUUID()}:dispatched`);
  let current = account;
  const fetch = vi.fn(() =>
    Promise.resolve(Response.json({ result: { data: { user: current } } })),
  );
  vi.stubGlobal('fetch', fetch);
  const session = createSession();
  const disconnect = session.connect();
  try {
    await vi.waitFor(() => expect(session.getSnapshot().state).toBe('error'));
    expect(fetch).toHaveBeenCalledTimes(1);
    current = {
      ...account,
      id: 'e5ebaca8-e4ce-4df1-9c71-120b262f0d2f',
      fullName: 'Taylor Example',
      email: 'taylor@example.test',
    };
    await session.check();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(session.getSnapshot().account).toBeUndefined();
    expect(session.getSnapshot().state).toBe('error');
  } finally {
    disconnect();
  }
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
