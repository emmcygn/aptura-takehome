// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Activity, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { createApiScope } from '../../trpc';
import { AccessGate, privateQuery, useAccess } from './access';
import { accessStore, untilStopped } from './details-access';

/** The parts of the shared access state that the whole app cannot reach on its own. */

const refusal = new HttpFailure(new Response(null, { status: 403 }), undefined);
const key = ['pipeline', 'application', 'one'];
const read = vi.fn<() => Promise<string>>();
/** Everything that was on the screen at the end of each commit. */
const painted: string[] = [];
let access: ReturnType<typeof useAccess> | undefined;

beforeEach(() => {
  read.mockReset();
  painted.length = 0;
  access = undefined;
});
afterEach(cleanup);

function Private() {
  access = useAccess();
  const query = useQuery({ queryKey: key, queryFn: read });
  return <p>{query.data ?? 'Loading'}</p>;
}

/** Its layout effect runs after those inside it, but before the browser can paint. */
function Page({ cache, mode }: { cache: QueryClient; mode: 'visible' | 'hidden' }) {
  return (
    <QueryClientProvider client={cache}>
      <Activity mode={mode}>
        <AccessGate title="Closed" message="Try again">
          <Private />
        </AccessGate>
      </Activity>
      <Painted mode={mode} />
    </QueryClientProvider>
  );
}

function Painted({ mode }: { mode: string }) {
  useLayoutEffect(() => {
    // Runs once React has finished every layout update, and before the browser paints.
    queueMicrotask(() => {
      if (mode === 'visible') painted.push(document.body.textContent ?? '');
    });
  }, [mode]);
  return null;
}

const newCache = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

describe('a page that is hidden when access is lost', () => {
  it.each(['close', 'readAgain'] as const)(
    'never paints or reads old data when it is shown again, after %s',
    async (how) => {
      const cache = newCache();
      read.mockResolvedValueOnce('Old private text');
      const view = render(<Page cache={cache} mode="visible" />);
      expect(await screen.findByText('Old private text')).toBeVisible();
      view.rerender(<Page cache={cache} mode="hidden" />);

      const store = accessStore(cache);
      act(() => {
        if (how === 'close') store.close();
        else store.readAgain(null);
      });
      expect(cache.getQueryData(key)).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(1);

      read.mockImplementation(() => {
        // Checked as the read starts, not after.
        expect(document.body).not.toHaveTextContent('Old private text');
        expect(cache.getQueryData(key)).toBeUndefined();
        return Promise.resolve('New text');
      });
      painted.length = 0;
      view.rerender(<Page cache={cache} mode="visible" />);
      await waitFor(() => expect(painted).not.toEqual([]));
      expect(painted.join()).not.toContain('Old private text');
      if (how === 'close') {
        expect(screen.getByText('Closed')).toBeVisible();
        expect(read).toHaveBeenCalledTimes(1);
        await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      }
      expect(await screen.findByText('New text')).toBeVisible();
      expect(read).toHaveBeenCalledTimes(2);
    },
  );
});

describe('the access state', () => {
  it('is separate for each query client, and so for each scope and account', async () => {
    const [old, current] = [newCache(), newCache()];
    read.mockResolvedValue('Private text');
    const first = render(<Page cache={old} mode="visible" />);
    await screen.findByText('Private text');
    const oldAccess = access;
    first.unmount();
    render(<Page cache={current} mode="visible" />);
    expect(await screen.findByText('Private text')).toBeVisible();
    const reads = read.mock.calls.length;
    act(() => {
      expect(oldAccess?.closeIfLost(refusal)).toBe(true);
      expect(oldAccess?.readIfLost(refusal, 'Old message')).toBe(true);
    });
    expect(screen.getByText('Private text')).toBeVisible();
    expect(screen.queryByText('Old message')).toBeNull();
    expect(current.getQueryData(key)).toBe('Private text');
    expect(read).toHaveBeenCalledTimes(reads);
    expect(accessStore(current).get().period).toBe(0);
  });

  it('keeps every marker, and everything else under pipeline', () => {
    const cache = newCache();
    const kept = [
      ['pipeline', 'submit-sent', 'me', 'one'],
      ['pipeline', 'shared-writes', 'me'],
      ['pipeline', 'cv-attach', 'me'],
      ['pipeline', 'withdraw-sent', 'me', 'one'],
      ['experts', 'details-save-uncertain', 'me'],
    ];
    const cleared = [
      ['experts', 'my-details'],
      ['pipeline', 'applications', null],
      ['pipeline', 'application', 'one'],
      ['pipeline', 'job', 'one'],
      ['pipeline', 'jobs', null],
    ];
    for (const queryKey of [...kept, ...cleared]) cache.setQueryData(queryKey, 'value');
    accessStore(cache).close();
    expect(kept.map((queryKey) => cache.getQueryData(queryKey))).toEqual(kept.map(() => 'value'));
    for (const queryKey of cleared) expect(cache.getQueryData(queryKey)).toBeUndefined();
  });

  it('ignores the answer to a check after another refusal', async () => {
    const cache = newCache();
    const store = accessStore(cache);
    let answer: (value: unknown) => void = () => undefined;
    const checked = store.checkFirst(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      { owner: {}, text: 'Old message' },
    );
    store.close();
    const closed = store.get();
    answer('worked');
    await checked;
    expect(store.get()).toEqual(closed);
    expect(closed).toMatchObject({ period: 2, closedAt: 2, checking: false, notice: null });
  });

  it('a check that never ends offers Retry, and its late answer changes nothing', async () => {
    vi.useFakeTimers();
    try {
      const store = accessStore(newCache());
      let answer: (value: unknown) => void = () => undefined;
      const checked = store.checkFirst(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
        null,
      );
      expect(store.get().checking).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000);
      await checked;
      const closed = store.get();
      expect(closed).toMatchObject({ period: 2, closedAt: 2, checking: false });
      answer('worked');
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get()).toEqual(closed);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * A section that another strand owns, with its own gate, key, dialog and link. It uses only what
 * `access.tsx` exports, as that section will. The real API scope runs its reads.
 */
describe('a section that another strand owns', () => {
  const sectionKey = ['another-strand', 'status'];
  const marker = ['another-strand', 'sent', 'me'];
  const readSection = vi.fn<() => Promise<string>>();
  const readMine = vi.fn<() => Promise<string>>();
  const send = vi.fn<() => Promise<string>>();
  const openLink = vi.fn();
  const afterRefusal = vi.fn<(text: string) => void>();
  const PRIVATE = /Section text|Section dialog|My text/;

  beforeEach(() => {
    for (const mock of [readSection, readMine, send, openLink, afterRefusal]) mock.mockReset();
    readSection.mockResolvedValue('Section text');
    readMine.mockResolvedValue('My text');
  });

  const newScope = () =>
    createApiScope(
      () => ({
        accountId: 'account',
        signal: new AbortController().signal,
        assertCurrent: () => undefined,
        confirmCurrent: () => Promise.resolve(),
      }),
      () => undefined,
    );
  type Scope = ReturnType<typeof newScope>;

  function Section({ scope }: { scope: Scope }) {
    const cache = useQueryClient();
    const own = useAccess();
    const query = useQuery(privateQuery(scope, cache, sectionKey, readSection));
    async function proceed() {
      try {
        openLink(await own.action(send(), 'Could not continue'));
      } catch {
        afterRefusal(document.body.textContent ?? '');
      }
    }
    return (
      <>
        <p>{query.data ?? 'Loading the section'}</p>
        {query.data !== undefined && createPortal(<p>Section dialog</p>, document.body)}
        <button onClick={() => void proceed()}>Continue</button>
        <button onClick={() => void query.refetch()}>Refresh the section</button>
      </>
    );
  }

  function Mine({ scope }: { scope: Scope }) {
    const query = useQuery(privateQuery(scope, useQueryClient(), key, readMine));
    return (
      <>
        <p>{query.data ?? 'Loading mine'}</p>
        <button onClick={() => void query.refetch()}>Refresh mine</button>
      </>
    );
  }

  type ShowProps = { scope: Scope; section?: 'visible' | 'hidden' | 'none' };
  function Show({ scope, section = 'visible' }: ShowProps) {
    return (
      <QueryClientProvider client={scope.queryClient}>
        <AccessGate title="Mine is closed" message="Try again">
          <Mine scope={scope} />
        </AccessGate>
        {section !== 'none' && (
          <Activity mode={section}>
            <AccessGate title="The section is closed" message="Try again">
              <Section scope={scope} />
            </AccessGate>
          </Activity>
        )}
      </QueryClientProvider>
    );
  }

  async function open(section?: ShowProps['section']) {
    const scope = newScope();
    scope.queryClient.setQueryData(marker, 'sent');
    const view = render(<Show scope={scope} {...(section && { section })} />);
    await screen.findByText('My text');
    if (section === undefined) await screen.findByText('Section dialog');
    const click = (name: string) => userEvent.click(screen.getByRole('button', { name }));
    return { scope, cache: scope.queryClient, view, click };
  }

  function expectCleared(cache: QueryClient) {
    expect(document.body).not.toHaveTextContent(PRIVATE);
    expect(cache.getQueryData(key)).toBeUndefined();
    expect(cache.getQueryData(sectionKey)).toBeUndefined();
    expect(cache.getQueryData(marker)).toBe('sent');
  }

  function held() {
    let settle: { resolve: (value: string) => void; reject: (error: Error) => void } | undefined;
    const promise = new Promise<string>((resolve, reject) => {
      settle = { resolve, reject };
    });
    return {
      promise,
      resolve: (value: string) => act(async () => settle?.resolve(value)),
      reject: (error: Error) => act(async () => settle?.reject(error)),
    };
  }

  it.each([
    ['its own', 'Refresh the section', readSection],
    ['my', 'Refresh mine', readMine],
  ] as const)(
    'is hidden with mine after %s refused read, until each has its own Retry',
    async (_, button, refused) => {
      const { cache, click } = await open();
      refused.mockRejectedValueOnce(refusal);
      await click(button);
      expect(await screen.findByText('The section is closed')).toBeVisible();
      expect(screen.getByText('Mine is closed')).toBeVisible();
      expectCleared(cache);

      const [mine, section] = [readMine.mock.calls.length, readSection.mock.calls.length];
      readSection.mockImplementationOnce(() => {
        expectCleared(cache);
        return Promise.resolve('Section text');
      });
      const [, retrySection] = screen.getAllByRole('button', { name: 'Try again' });
      if (retrySection === undefined) throw new Error('Each section needs its own Retry');
      await userEvent.click(retrySection);
      expect(await screen.findByText('Section dialog')).toBeVisible();
      expect(readSection).toHaveBeenCalledTimes(section + 1);
      // Retry here does not open, or read for, the other one.
      expect(screen.getByText('Mine is closed')).toBeVisible();
      expect(readMine).toHaveBeenCalledTimes(mine);
      await click('Try again');
      expect(await screen.findByText('My text')).toBeVisible();
      expect(readMine).toHaveBeenCalledTimes(mine + 1);
    },
  );

  it('hides and clears everything before its refused action continues', async () => {
    const { cache, click } = await open();
    const [mine, section] = [held(), held()];
    readMine.mockReturnValueOnce(mine.promise);
    readSection.mockReturnValueOnce(section.promise);
    send.mockRejectedValueOnce(refusal);
    afterRefusal.mockImplementation(() => expectCleared(cache));
    await click('Continue');
    expect(await screen.findByText('Could not continue')).toBeVisible();
    expect(afterRefusal).toHaveBeenCalledTimes(1);
    expect(afterRefusal.mock.results).toEqual([{ type: 'return', value: undefined }]);
    expect(openLink).not.toHaveBeenCalled();
    expectCleared(cache);
    // Each makes its own new read, and one working does not show the other.
    await section.resolve('Section text');
    expect(await screen.findByText('Section dialog')).toBeVisible();
    expect(screen.getByText('Loading mine')).toBeVisible();
    await mine.resolve('My text');
    expect(await screen.findByText('My text')).toBeVisible();
  });

  it('closes the others when its action is refused after it has gone', async () => {
    const { scope, cache, view, click } = await open();
    const sent = held();
    send.mockReturnValueOnce(sent.promise);
    await click('Continue');
    view.rerender(<Show scope={scope} section="none" />);
    const next = held();
    readMine.mockReturnValueOnce(next.promise);
    await sent.reject(refusal);
    expectCleared(cache);
    expect(screen.getByText('Loading mine')).toBeVisible();
  });

  it('never opens a link, or shows or keeps a read, from before access was lost', async () => {
    const { cache, click } = await open();
    const [sent, oldRead] = [held(), held()];
    send.mockReturnValueOnce(sent.promise);
    readSection.mockReturnValueOnce(oldRead.promise);
    await click('Continue');
    await click('Refresh the section');
    readMine.mockRejectedValueOnce(refusal);
    await click('Refresh mine');
    await screen.findByText('The section is closed');
    const [, retrySection] = screen.getAllByRole('button', { name: 'Try again' });
    if (retrySection === undefined) throw new Error('Each section needs its own Retry');
    const newRead = held();
    readSection.mockReturnValueOnce(newRead.promise);
    await userEvent.click(retrySection);
    await sent.resolve('https://late.test/');
    await oldRead.resolve('Section text from before');
    expect(openLink).not.toHaveBeenCalled();
    expect(afterRefusal).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Loading the section')).toBeVisible();
    expectCleared(cache);
    await newRead.resolve('Section text');
    expect(await screen.findByText('Section dialog')).toBeVisible();
  });

  it('reads nothing when it first appears during a check, then needs Retry if it fails', async () => {
    const { scope, cache, view } = await open('none');
    const check = held();
    act(() => void accessStore(cache).checkFirst(() => check.promise, null));
    view.rerender(<Show scope={scope} />);
    expect(screen.getAllByText('Checking your access…').length).toBeGreaterThan(0);
    expect(readSection).not.toHaveBeenCalled();
    expectCleared(cache);
    await check.reject(refusal);
    expect(await screen.findByText('The section is closed')).toBeVisible();
    expect(readSection).not.toHaveBeenCalled();
  });

  it('reads for itself when it first appears after a close, and mine stays closed', async () => {
    const { scope, cache, view } = await open('none');
    act(() => accessStore(cache).close());
    view.rerender(<Show scope={scope} />);
    expect(await screen.findByText('Section dialog')).toBeVisible();
    expect(readSection).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Mine is closed')).toBeVisible();
  });

  it('is cleared while hidden, and shows no old dialog and reads nothing when it returns', async () => {
    const { scope, cache, view, click } = await open();
    view.rerender(<Show scope={scope} section="hidden" />);
    const reads = readSection.mock.calls.length;
    readMine.mockRejectedValueOnce(refusal);
    await click('Refresh mine');
    await screen.findByText('Mine is closed');
    expectCleared(cache);
    view.rerender(<Show scope={scope} />);
    expect(screen.getByText('The section is closed')).toBeVisible();
    expectCleared(cache);
    expect(readSection).toHaveBeenCalledTimes(reads);
  });

  // The same account signing in again and another account both get a new scope.
  it('is not changed by late replies from an old scope, for any account', async () => {
    const { cache: oldCache, view, click } = await open();
    const [sent, oldRead] = [held(), held()];
    send.mockReturnValueOnce(sent.promise);
    readSection.mockReturnValueOnce(oldRead.promise);
    await click('Continue');
    await click('Refresh the section');
    view.unmount();
    const { cache } = await open();
    const reads = readSection.mock.calls.length;
    await sent.reject(refusal);
    await oldRead.resolve('Section text from before');
    expect(accessStore(oldCache).get().period).toBe(1);
    expect(accessStore(cache).get().period).toBe(0);
    expect(screen.getByText('Section text')).toBeVisible();
    expect(screen.getByText('My text')).toBeVisible();
    expect(cache.getQueryData(sectionKey)).toBe('Section text');
    expect(readSection).toHaveBeenCalledTimes(reads);
    expect(openLink).not.toHaveBeenCalled();
  });
});

describe('untilStopped', () => {
  function start<T>(isRefusal?: (value: T) => boolean) {
    const controller = new AbortController();
    const gate = { close: vi.fn(), closeIfLost: vi.fn(() => true) };
    let settle: { resolve: (value: T) => void; reject: (error: Error) => void } | undefined;
    const request = new Promise<T>((resolve, reject) => {
      settle = { resolve, reject };
    });
    const waiting = untilStopped(request, controller.signal, gate, isRefusal);
    return { controller, gate, waiting, settle: () => settle };
  }

  it('stops waiting at once, then still reports a late refusal', async () => {
    const { controller, gate, waiting, settle } = start();
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(gate.closeIfLost).not.toHaveBeenCalled();
    settle()?.reject(refusal);
    await waitFor(() => expect(gate.closeIfLost).toHaveBeenCalledWith(refusal));
  });

  it.each([true, false])('reports a late result only if it is a refusal (%s)', async (refused) => {
    const { controller, gate, waiting, settle } = start<string>(() => refused);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    settle()?.resolve('late');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(gate.close).toHaveBeenCalledTimes(refused ? 1 : 0);
  });

  it('leaves the caller to handle a reply that was not stopped', async () => {
    const { gate, waiting, settle } = start();
    settle()?.reject(refusal);
    await expect(waiting).rejects.toBe(refusal);
    expect(gate.closeIfLost).not.toHaveBeenCalled();
  });
});
