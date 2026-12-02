import { webcrypto } from 'node:crypto';
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { wireReply, type Reply } from './wire';

export { account, requestId, wireReply, type Reply } from './wire';

beforeEach(() => {
  vi.stubGlobal('scrollTo', () => undefined);
  localStorage.clear();
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('crypto', webcrypto);
  installLocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'locks');
  localStorage.clear();
  vi.unstubAllGlobals();
});

/** `system.providerModes` in tests: every provider is the built-in practice one. */
export const PRACTICE_MODES = {
  payouts: 'practice',
  identity: 'practice',
  esign: 'practice',
  sourcing: 'practice',
  sequences: 'practice',
} as const;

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
    // Every page may read which providers are stand-ins; here they all are.
    if (path === 'system.providerModes') return wireReply(path, { data: PRACTICE_MODES });
    return wireReply(path, await respond(path, input));
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

export function installLocks(enabled = true) {
  const queues = new Map<string, { mode: LockMode; run: () => void }[]>();
  const held = new Map<string, LockMode[]>();

  function drain(name: string) {
    const queue = queues.get(name);
    const active = held.get(name) ?? [];
    held.set(name, active);
    while (queue?.length) {
      const next = queue[0];
      if (!next) return;
      if (active.includes('exclusive') || (active.length && next.mode === 'exclusive')) return;
      queue.shift();
      next.run();
    }
  }

  function request<T>(
    name: string,
    options: LockOptions | ((lock: Lock | null) => T | Promise<T>),
    callback?: (lock: Lock | null) => T | Promise<T>,
  ): Promise<T> {
    const settings = typeof options === 'function' ? {} : options;
    const action = typeof options === 'function' ? options : callback;
    if (!action) throw new Error('Missing lock callback');
    const mode = settings.mode ?? 'exclusive';
    return new Promise<T>((resolve, reject) => {
      const queue = queues.get(name) ?? [];
      queues.set(name, queue);
      const entry = {
        mode,
        run() {
          settings.signal?.removeEventListener('abort', abort);
          const active = held.get(name);
          if (!active) throw new Error('Missing active lock queue');
          active.push(mode);
          const release = () => {
            active.splice(active.indexOf(mode), 1);
            drain(name);
          };
          void Promise.resolve()
            .then(() => action({ name, mode }))
            .then(
              (value) => {
                release();
                resolve(value);
              },
              (error: unknown) => {
                release();
                reject(error);
              },
            );
        },
      };
      function abort() {
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
        reject(settings.signal?.reason);
        drain(name);
      }
      if (settings.signal?.aborted) {
        abort();
        return;
      }
      settings.signal?.addEventListener('abort', abort, { once: true });
      const active = held.get(name) ?? [];
      if (
        settings.ifAvailable &&
        (queue.length || active.includes('exclusive') || (active.length && mode === 'exclusive'))
      ) {
        void Promise.resolve()
          .then(() => action(null))
          .then(resolve, reject);
      } else {
        queue.push(entry);
        drain(name);
      }
    });
  }

  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: enabled ? { request } : undefined,
  });
}
