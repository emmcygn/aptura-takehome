// @vitest-environment jsdom
/*
 * P3 and P4 through the queue entry, with the real `Deadline` (the server's time carried by the
 * monotonic clock) and no page at all, so no React value can allow a late send or stop an early
 * one. The cutoff is read just before every send. Written after the fix: the queue's own tests
 * (`save-queue.cutoff.test.ts`) were run first against the old code.
 *
 * The fake monotonic clock is `performance`. `Date` is moved by an hour in one test and nothing
 * changes. Every mock stops after a fixed number of calls and every run has a fixed number of steps.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Assessments from './assessments.page';
import { acquireQueue } from './attempt-queues';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  minePage,
  progress,
  renderPage,
  resetKit,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
const NOTICE = /Some answers you typed in this tab may not be saved/i;
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
/** The cutoff, in fake monotonic milliseconds after the entry was made. */
const T = 10_000;

async function goTo(time: number) {
  const delta = time - performance.now();
  if (delta > 0) await act(() => vi.advanceTimersByTimeAsync(delta));
}

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.listMine.query.mockResolvedValue(minePage());
  save.mockImplementation(() =>
    save.mock.calls.length > 40
      ? new Promise(() => undefined)
      : Promise.reject(new TypeError('Network unreachable')),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function entryFor() {
  // Due at 5 s and cutoff at 10 s on the server's clock, read at the moment the entry is made.
  const view = attemptView({
    revision: 4,
    serverNow: at(0),
    dueAt: at(5),
    cutoffAt: at(10),
  });
  const acquired = acquireQueue(
    { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
    view as never,
  );
  if ('refused' in acquired) throw new Error('refused');
  return acquired.entry;
}

describe('an edit pause that ends around the cutoff, with no page open', () => {
  // The queue is locked at the due time (5 s), so an edit is made by unlocking: this is the case
  // where extra time was approved, or the page's own lock came late. The pause (800 ms) ends at
  // -1, 0 and +1 ms from the cutoff.
  it.each([
    [-1, 1],
    [0, 0],
    [1, 0],
  ] as const)('%i ms: %i send(s)', async (offset, sends) => {
    const entry = entryFor();
    entry.attach(() => undefined);
    entry.queue.unlock();
    await goTo(T + offset - 800);
    entry.queue.unlock();
    entry.queue.edit('q1', choices('a'));
    await goTo(T + 20);
    expect(save).toHaveBeenCalledTimes(sends);
  });
});

describe('never-sent work, and a running save, at the cutoff', () => {
  it('shows the notice when the attempt ends, with no page open', async () => {
    const entry = entryFor();
    entry.queue.unlock();
    await goTo(T - 200);
    entry.queue.edit('q1', choices('a'));
    await goTo(T + 5_000);
    expect(save).toHaveBeenCalledTimes(0);
    expect(entry.queue.getSnapshot().cutoffStopped).toBe(true);
    // Nothing is told before the end is known.
    renderPage(<Assessments />);
    await settle();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    // The end is seen: the work that was never sent is lost, and the notice says so, once.
    entry.observe(
      progress({
        state: 'waiting',
        endReason: 'time_limit',
        revision: 5,
        serverNow: at(16),
      }) as never,
    );
    await settle();
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('a save running at the cutoff finishes, and nothing is sent after it', async () => {
    let reply: (value: unknown) => void = () => undefined;
    save.mockReset();
    save.mockImplementation(() => new Promise((resolve) => (reply = resolve)));
    const entry = entryFor();
    entry.queue.unlock();
    await goTo(T - 900);
    entry.queue.edit('q1', choices('a'));
    await goTo(T - 50);
    expect(save).toHaveBeenCalledTimes(1);
    entry.queue.edit('q2', choices('b'));
    await goTo(T + 100);
    reply({
      outcome: 'saved',
      attempt: progress({ revision: 5, answers: { q1: choices('a') }, serverNow: at(10) }),
    });
    await settle();
    await goTo(T + 30_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(entry.queue.getSnapshot().answers['q1']).toEqual(choices('a'));
  });

  it('a jump of Date by an hour changes nothing: only the monotonic clock counts', async () => {
    const entry = entryFor();
    entry.queue.unlock();
    await goTo(T - 3_000);
    vi.setSystemTime(Date.now() + 3_600_000);
    entry.queue.edit('q1', choices('a'));
    await goTo(T + 100);
    // The send at 7.2 s (before the cutoff) went out and was lost. Nothing went out after.
    const sends = save.mock.calls.length;
    vi.setSystemTime(Date.now() - 7_200_000);
    entry.queue.saveSoon();
    await goTo(T + 30_000);
    expect(save.mock.calls.length).toBe(sends);
  });
});
