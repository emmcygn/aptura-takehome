// @vitest-environment jsdom
/*
 * The queues kept outside the pages: what they do with extra time, when they are removed, and what
 * opening a page does to them. Everything here is about what the queue does with nobody watching.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render } from '@testing-library/react';
import { StrictMode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiScope } from '../../trpc';
import { acquireQueue, peekQueue, type QueueEntry } from './attempt-queues';
import type { AttemptView } from './delivery-api';
import { attemptView, choices, progress } from './test-kit';

const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
const DAY = 86_400;

function setup() {
  const ended = new AbortController();
  const scope = { gone: ended.signal } as unknown as ApiScope;
  const sends: Array<{
    input: { attemptId: string; saveId: string; baseRevision: number };
    resolve: (reply: unknown) => void;
    reject: (error: unknown) => void;
  }> = [];
  const delivery = {
    saveAnswers: {
      mutate: (input: (typeof sends)[number]['input']) =>
        new Promise((resolve, reject) => {
          sends.push({ input, resolve, reject });
        }),
    },
  };
  const view = (over: Parameters<typeof progress>[0] = {}, attemptId = 'a1'): AttemptView => {
    const base = attemptView(over) as unknown as AttemptView;
    return { ...base, progress: { ...base.progress, attemptId } };
  };
  const open = (attemptId = 'a1', over: Parameters<typeof progress>[0] = {}) => {
    const acquired = acquireQueue(
      { scope, accountId: 'u1', attemptId, delivery: delivery as never },
      view(over, attemptId),
    );
    if ('refused' in acquired) return acquired;
    return { ...acquired, attach: () => acquired.entry.attach(() => undefined) };
  };
  const taken = (attemptId = 'a1', over: Parameters<typeof progress>[0] = {}) => {
    const result = open(attemptId, over);
    if ('refused' in result) throw new Error(`refused: ${result.refused}`);
    const detach = result.attach();
    return { entry: result.entry, detach };
  };
  return { ended, scope, sends, view, open, taken, delivery };
}

const savedReply = (revision: number, over: Parameters<typeof progress>[0] = {}) => ({
  outcome: 'saved',
  attempt: progress({
    revision,
    answers: { q1: choices('a') },
    savedAt: '2026-12-01T10:42:00.000Z',
    ...over,
  }),
});

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('time added to an attempt nobody has open', () => {
  const timed = { serverNow: at(0), dueAt: at(10), cutoffAt: at(15) };

  it('takes edits again when a save reply says there is more time', async () => {
    const { taken, sends } = setup();
    const { entry, detach } = taken('a1', timed);
    detach();
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(entry.queue.getSnapshot().locked).toBe(true);
    await act(async () =>
      sends[0]?.resolve(savedReply(1, { serverNow: at(11), dueAt: at(100), cutoffAt: at(105) })),
    );
    expect(entry.queue.getSnapshot().locked).toBe(false);
    expect(entry.queue.edit('q2', choices('c'))).toBe(true);
  });

  it('locks at the new deadline, and an older reply never brings it forward', async () => {
    const { taken, sends } = setup();
    const { entry } = taken('a1', timed);
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    entry.observe(progress({ serverNow: at(5), dueAt: at(60), cutoffAt: at(65) }) as never);
    // A slow reply from before the extension turns up late.
    entry.observe(progress({ serverNow: at(3), dueAt: at(10), cutoffAt: at(15) }) as never);
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(entry.queue.getSnapshot().locked).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(40_000));
    expect(entry.queue.getSnapshot().locked).toBe(true);
    expect(sends.length).toBeGreaterThan(0);
  });

  it('never unlocks a queue that has stopped', async () => {
    const { taken } = setup();
    const { entry } = taken('a1', timed);
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(entry.queue.getSnapshot().locked).toBe(true);
    entry.queue.stop();
    entry.observe(progress({ serverNow: at(11), dueAt: at(100), cutoffAt: at(105) }) as never);
    expect(entry.queue.getSnapshot().locked).toBe(true);
  });

  it('never sets a timer longer than a browser can hold, and still locks on time', async () => {
    const { taken } = setup();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const { entry } = taken('a1', {
      serverNow: at(0),
      dueAt: at(30 * DAY),
      cutoffAt: at(30 * DAY + 5),
    });
    await act(() => vi.advanceTimersByTimeAsync(25 * DAY * 1_000));
    expect(entry.queue.getSnapshot().locked).toBe(false);
    for (const call of spy.mock.calls) {
      expect(Number(call[1] ?? 0)).toBeLessThanOrEqual(2_147_483_647);
    }
    await act(() => vi.advanceTimersByTimeAsync(5 * DAY * 1_000 + 1_000));
    expect(entry.queue.getSnapshot().locked).toBe(true);
  });
});

describe('a queue stays open when its page goes away', () => {
  it('is still there, and still working, after the page is hidden and shown again', async () => {
    const { taken, open } = setup();
    const { entry, detach } = taken();
    detach();
    await Promise.resolve();
    expect(entry.queue.getSnapshot().stopped).toBe(false);
    const again = open();
    if ('refused' in again) throw new Error('refused');
    expect(again.entry).toBe(entry);
    again.attach();
    expect(entry.queue.edit('q1', choices('a'))).toBe(true);
  });

  it('survives being hidden twice', async () => {
    const { taken, open } = setup();
    const first = taken();
    first.detach();
    await Promise.resolve();
    const second = open();
    if ('refused' in second) throw new Error('refused');
    const detach = second.attach();
    detach();
    await Promise.resolve();
    expect(first.entry.queue.getSnapshot().stopped).toBe(false);
    expect(second.entry).toBe(first.entry);
  });

  it('is emptied when its sign-in ends', async () => {
    const { taken, ended } = setup();
    const { entry, detach } = taken();
    detach();
    entry.queue.edit('q1', choices('a'));
    ended.abort();
    expect(entry.queue.getSnapshot().stopped).toBe(true);
    expect(entry.queue.getSnapshot().answers).toEqual({});
  });
});

describe('the limit of five queues', () => {
  function five(taken: ReturnType<typeof setup>['taken']) {
    return ['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => taken(id));
  }

  it('replaces only a queue that is safe to remove, when a sixth attempt opens', async () => {
    const { taken, open, scope } = setup();
    const entries = five(taken);
    for (const item of entries) item.detach();
    // Two of them hold answers that are not saved. Those must stay.
    entries[0]?.entry.queue.edit('q1', choices('a'));
    entries[2]?.entry.queue.edit('q1', choices('a'));
    // One is still showing on a page.
    entries[1]?.entry.attach(() => undefined);
    const sixth = open('a6');
    if ('refused' in sixth) throw new Error(`refused: ${sixth.refused}`);
    sixth.attach();
    expect(peekQueue(scope, 'u1', 'a6')).toBe(sixth.entry);
    const gone = entries.filter(
      (item) => peekQueue(scope, 'u1', item.entry.view.progress.attemptId) === undefined,
    );
    expect(gone).toHaveLength(1);
    expect([entries[3], entries[4]]).toContain(gone[0]);
    expect(gone[0]?.entry.queue.getSnapshot().stopped).toBe(true);
    for (const kept of [entries[0], entries[1], entries[2]]) {
      expect(kept?.entry.queue.getSnapshot().stopped).toBe(false);
    }
    expect(entries[0]?.entry.queue.getSnapshot().answers).toEqual({ q1: choices('a') });
  });

  it('refuses a sixth attempt when every queue holds something', async () => {
    const { taken, open } = setup();
    const entries = five(taken);
    for (const item of entries) {
      item.detach();
      item.entry.queue.edit('q1', choices('a'));
    }
    expect(open('a6')).toEqual({ refused: 'full' });
    for (const item of entries) expect(item.entry.queue.getSnapshot().stopped).toBe(false);
  });

  it.each([
    [
      'a save in flight',
      (entry: QueueEntry) => {
        entry.queue.edit('q1', choices('a'));
        entry.queue.saveSoon();
      },
    ],
    [
      'a flush waiting',
      (entry: QueueEntry) => {
        entry.queue.edit('q1', choices('a'));
        void entry.queue.flush();
      },
    ],
  ])('does not remove a queue with %s', async (_name, busy) => {
    const { taken, open } = setup();
    const entries = five(taken);
    for (const item of entries) item.detach();
    for (const item of entries) busy(item.entry);
    expect(open('a6')).toEqual({ refused: 'full' });
  });

  it('removes a queue for an attempt that has ended, but never one with answers in it', async () => {
    const { taken, open, sends } = setup();
    const entries = five(taken);
    for (const item of entries) item.detach();
    for (const item of entries.slice(1)) item.entry.queue.edit('q1', choices('a'));
    entries[0]?.entry.queue.edit('q1', choices('a'));
    entries[0]?.entry.queue.saveSoon();
    await act(async () =>
      sends[0]?.resolve({
        outcome: 'closed',
        attempt: progress({ state: 'waiting', endReason: 'handed_in', revision: 3 }),
      }),
    );
    expect(open('a6')).not.toEqual({ refused: 'full' });
  });
});

describe('opening a page for a queue that exists', () => {
  it('changes nothing while rendering, and makes no timers or listeners until it is shown', () => {
    const { open, scope } = setup();
    const before = vi.getTimerCount();
    const opened = open('a1', { serverNow: at(0), dueAt: at(100), cutoffAt: at(105) });
    if ('refused' in opened) throw new Error('refused');
    expect(peekQueue(scope, 'u1', 'a1')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(before);
    opened.attach();
    expect(peekQueue(scope, 'u1', 'a1')).toBe(opened.entry);
  });

  it('does not notify other subscribers, nor go back to older progress', async () => {
    const { taken, open, sends } = setup();
    const { entry, detach } = taken();
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await act(async () => sends[0]?.resolve(savedReply(2)));
    detach();
    const heard = vi.fn();
    entry.queue.subscribe(heard);
    const older = open('a1', { revision: 1 });
    if ('refused' in older) throw new Error('refused');
    expect(heard).not.toHaveBeenCalled();
    // A copy from before the save that was just confirmed must not replace what is known.
    older.entry.refresh({
      ...attemptView({ revision: 1 }),
      progress: progress({ revision: 1 }),
    } as unknown as AttemptView);
    const handler = vi.fn();
    older.entry.attach(handler);
    expect(handler.mock.calls[0]?.[0]).toMatchObject({ revision: 2 });
  });
});

function Listener({ entry }: { entry: QueueEntry }) {
  useSyncExternalStore(entry.queue.subscribe, entry.queue.getSnapshot);
  return null;
}

describe('rendering', () => {
  // A regression guard only. It passed before the change that made opening a page free of side
  // effects, so it does not prove that bug or its fix: React does not warn here either way. The
  // tests above count listeners, timers and registrations directly.
  it('writes no React warning when a page is opened for an existing queue under Strict Mode', () => {
    const { taken, view, scope } = setup();
    const { entry, detach } = taken();
    detach();
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    function Opening() {
      // What the attempt page does as it renders, with the server ahead of the queue.
      const acquired = acquireQueue(
        { scope, accountId: 'u1', attemptId: 'a1', delivery: {} as never },
        view({ revision: 3 }),
      );
      return <p>{'refused' in acquired ? 'refused' : 'open'}</p>;
    }
    render(
      <StrictMode>
        <Listener entry={entry} />
        <Opening />
      </StrictMode>,
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
