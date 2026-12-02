// @vitest-environment jsdom
/*
 * After the cutoff the entry locks the queue and sends what is left (`lockNow`). Every reply and
 * every fresh copy of the attempt looks at the deadline again, and each of those used to send
 * everything again at once: the retry wait was cancelled and the retry limit started over. A
 * server that is unreachable, or that never settles the save, then saw a send for every look.
 * The lock now happens once, when the deadline passes. Fixed numbers below, no loops.
 */
import { act, cleanup } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import type { ApiScope } from '../../trpc';
import { acquireQueue } from './attempt-queues';
import type { AttemptView } from './delivery-api';
import { attemptView, choices, progress } from './test-kit';

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const view = (): AttemptView =>
  attemptView({
    revision: 4,
    answers: { q1: choices('b') },
    serverNow: at(0),
    dueAt: at(1_000),
    cutoffAt: at(6_000),
  }) as unknown as AttemptView;

function setup(respond: (n: number) => 'lose' | 'unsettled') {
  const ended = new AbortController();
  const scope = { gone: ended.signal } as unknown as ApiScope;
  let count = 0;
  const delivery = {
    saveAnswers: {
      mutate: (input: { baseRevision: number }) => {
        const n = count;
        count += 1;
        // A hard stop, so a loop shows up as a big count and not as a frozen or crashed test run.
        if (n >= 300) return new Promise(() => undefined);
        if (respond(n) === 'lose') return Promise.reject(new TypeError('Network unreachable'));
        // "saved", but with an answer that is not the one sent.
        return Promise.resolve({
          outcome: 'saved',
          attempt: progress({
            revision: input.baseRevision + 1,
            answers: { q1: choices('c') },
            serverNow: at(0),
            dueAt: at(-1),
            cutoffAt: at(5_000),
          }),
        });
      },
    },
  };
  const acquired = acquireQueue(
    { scope, accountId: 'u1', attemptId: 'a1', delivery: delivery as never },
    view(),
  );
  if ('refused' in acquired) throw new Error('refused');
  acquired.entry.attach(vi.fn());
  return { entry: acquired.entry, count: () => count };
}

const looks = async (entry: ReturnType<typeof setup>['entry'], times: number, from = 10) => {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      entry.observe(
        progress({
          revision: from + i,
          serverNow: at(0),
          dueAt: at(-1),
          cutoffAt: at(5_000),
        }) as never,
      );
      await vi.advanceTimersByTimeAsync(0);
    });
  }
};

/*
 * A deadline that keeps moving a few milliseconds later. Every mock stops answering after a fixed
 * number of calls, every run has a fixed number of steps, and the checks are on the total number
 * of sends and on the gap between every two sends.
 */
type Kind =
  | 'different'
  | 'stale'
  | 'lost'
  | 'matching'
  | 'closed'
  | 'access_ended'
  | 'final'
  | 'refused'
  | 'timeout'
  | 'session';

const httpError = (status: number, code: string, reason: string) =>
  new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });

/** `shift` moves the server's clock, in seconds, in every reply: a jump forwards or back. */
function moving(kind: Kind, moveBy: (n: number) => number, shift = 0) {
  const ended = new AbortController();
  const scope = { gone: ended.signal } as unknown as ApiScope;
  const times: number[] = [];
  const delivery = {
    saveAnswers: {
      mutate: (input: { baseRevision: number }) => {
        const n = times.length;
        times.push(Date.now());
        if (n >= 60 || kind === 'timeout') return new Promise(() => undefined);
        if (kind === 'lost') return Promise.reject(new TypeError('Network unreachable'));
        if (kind === 'final') return Promise.reject(httpError(400, 'BAD_REQUEST', 'invalid_input'));
        if (kind === 'refused') return Promise.reject(httpError(403, 'FORBIDDEN', 'wrong_site'));
        if (kind === 'session') return Promise.reject(new DOMException('cut short', 'AbortError'));
        const state =
          kind === 'closed' ? 'waiting' : kind === 'access_ended' ? 'access_ended' : 'open';
        return Promise.resolve({
          outcome:
            kind === 'stale'
              ? 'stale'
              : kind === 'closed'
                ? 'closed'
                : kind === 'access_ended'
                  ? 'access_ended'
                  : 'saved',
          attempt: progress({
            state,
            revision: input.baseRevision + 1,
            // Stale with the answers the page already had: no conflict, so the save goes again.
            answers:
              kind === 'stale'
                ? { q1: choices('b') }
                : kind === 'matching'
                  ? { q1: choices('a') }
                  : { q1: choices('c') },
            serverNow: at(shift),
            dueAt: at(moveBy(n)),
            cutoffAt: at(5_000),
          }),
        });
      },
    },
  };
  const acquired = acquireQueue(
    { scope, accountId: 'u1', attemptId: 'a1', delivery: delivery as never },
    view(),
  );
  if ('refused' in acquired) throw new Error('refused');
  acquired.entry.attach(vi.fn());
  return { entry: acquired.entry, times, ended };
}

const steps = async (count: number, ms: number) => {
  for (let i = 0; i < count; i += 1) await act(() => vi.advanceTimersByTimeAsync(ms));
};
const gaps = (times: number[]) => times.slice(1).map((time, i) => time - (times[i] ?? 0));

describe.each([
  ['saved with a different answer', 'different'],
  ['stale', 'stale'],
] as const)('a deadline that moves a few ms later with every reply, replies %s', (_name, kind) => {
  it.each([
    ['forwards', () => 5],
    ['forwards and back', (n: number) => (n % 2 === 0 ? 5 : -5)],
  ])('sends a bounded number of saves, %s', async (_way, moveBy) => {
    const { entry, times } = moving(kind, moveBy);
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    // 400 steps of 50 ms: twenty seconds, past the first deadline at one second.
    await steps(400, 50);
    // One send, the immediate send again, a growing wait four times, and one final send.
    expect(times.length).toBeLessThanOrEqual(8);
    // Only the immediate send again and the one final send may follow another at once. The rest
    // wait at least the short wait used near the cutoff.
    expect(gaps(times).filter((gap) => gap < 500).length).toBeLessThanOrEqual(2);
    expect(entry.queue.getSnapshot().gaveUp).toBe(true);
  });
});

// Every other kind of reply, with the deadline moving a few ms later with each one, forwards and
// back. `most` is the most sends in twenty seconds. A reply that ends the attempt, a final error and
// a refusal stop everything; the rest are bounded by the normal limits and the one final send.
describe.each([
  ['saved with the same answer', 'matching', 2],
  ['closed', 'closed', 2],
  ['access_ended', 'access_ended', 2],
  ['a final error', 'final', 2],
  ['a refusal', 'refused', 2],
  ['no answer at all (a timeout)', 'timeout', 16],
  ['a lost reply', 'lost', 16],
  ['a session wait', 'session', 45],
] as const)('a moving deadline, replies: %s', (_name, kind, most) => {
  it.each([
    ['forwards', () => 5],
    ['forwards and back', (n: number) => (n % 2 === 0 ? 5 : -5)],
  ])('sends a bounded number of saves, %s', async (_way, moveBy) => {
    const { entry, times } = moving(kind, moveBy);
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await steps(400, 50);
    expect(times.length).toBeLessThanOrEqual(most);
    expect(times.length).toBeGreaterThanOrEqual(1);
    // No two saves closer than the short wait used near the cutoff, except the one final send.
    expect(gaps(times).filter((gap) => gap < 500).length).toBeLessThanOrEqual(1);
  });
});

// The server's clock jumping an hour forwards or back in a reply, and the browser's clock jumping
// too. The real `Deadline` is used: it works from the browser's monotonic clock, so a jump of the
// system clock does not move it, and a reply whose server time is earlier never adds time.
describe('clock jumps', () => {
  it.each([
    ['the server clock jumps forwards an hour', 3_600, 0],
    ['the server clock jumps back an hour', -3_600, 0],
    ['the browser clock jumps forwards an hour', 0, 3_600_000],
    ['the browser clock jumps back an hour', 0, -3_600_000],
  ])('%s: saves stay bounded', async (_name, shift, browserJumpMs) => {
    const { entry, times } = moving('different', () => 5, shift);
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await steps(100, 50);
    if (browserJumpMs !== 0) vi.setSystemTime(Date.now() + browserJumpMs);
    await steps(300, 50);
    expect(times.length).toBeLessThanOrEqual(8);
    expect(gaps(times).filter((gap) => gap < 500 && gap >= 0).length).toBeLessThanOrEqual(2);
  });
});

// A delayed send for `online` events is cancelled by each of these. After enough fake time that it
// would have sent, nothing has. Two saves have been lost, so the next normal retry is 2 seconds
// after the first `online` save. Until then, only `online` could send.
describe('the delayed send for online events is cancelled by', () => {
  async function waitingWithDelayedEvent() {
    const made = moving('lost', () => 100_000);
    // A much later deadline. Otherwise, the automatic final send at one second would hide the result.
    made.entry.observe(
      progress({
        revision: 5,
        serverNow: at(0),
        dueAt: at(100_000),
        cutoffAt: at(105_000),
      }) as never,
    );
    made.entry.queue.edit('q1', choices('a'));
    made.entry.queue.saveSoon();
    await steps(1, 10);
    // The first online save, then a second event 100 ms later: queued for a second after the first.
    made.entry.queue.reconnected();
    await steps(1, 100);
    made.entry.queue.reconnected();
    return made;
  }

  it('nothing: without any of the others, it sends one second after the first online save', async () => {
    const { times } = await waitingWithDelayedEvent();
    const before = times.length;
    await steps(10, 100);
    expect(times.length).toBe(before + 1);
    expect(times[before]! - times[before - 1]!).toBe(1_000);
  });

  it('the sign-in ending', async () => {
    const { entry, times, ended } = await waitingWithDelayedEvent();
    const before = times.length;
    ended.abort();
    await steps(100, 100);
    expect(entry.queue.getSnapshot().stopped).toBe(true);
    expect(times.length).toBe(before);
  });

  it('a permanent ending seen by the page', async () => {
    const { entry, times } = await waitingWithDelayedEvent();
    const before = times.length;
    entry.observe(progress({ state: 'waiting', revision: 9, serverNow: at(0) }) as never);
    entry.end();
    await steps(100, 100);
    expect(entry.queue.getSnapshot().stopped).toBe(true);
    expect(times.length).toBe(before);
  });

  it('the queue being wiped', async () => {
    const { entry, times } = await waitingWithDelayedEvent();
    const before = times.length;
    entry.queue.wipe();
    await steps(100, 100);
    expect(times.length).toBe(before);
  });

  // This calls `cancelOnline` directly, as a hidden or closed page does. The real page is tested in
  // `final-send.page.test.tsx`.
  it('cancelOnline, and the send would otherwise have come', async () => {
    const { entry, times } = await waitingWithDelayedEvent();
    const before = times.length;
    entry.queue.cancelOnline();
    // 1,100 ms after the first online save: past when the delayed save was due (1,000 ms), but
    // before the next normal retry (2,000 ms).
    await steps(10, 100);
    expect(times.length).toBe(before);
  });
});

// A current refusal on the save an `online` event sent: it clears the private data and cancels the
// delayed send for the next event. After enough time that the delayed send would have gone, no
// other save has.
describe.each([
  [401, 'UNAUTHORIZED', 'signed_out'],
  [403, 'FORBIDDEN', 'wrong_site'],
  [404, 'NOT_FOUND', 'not_found'],
] as const)('a current %i on the save an online event sent', (status, code, reason) => {
  it('clears the held answers, cancels the delayed send, and nothing more is sent', async () => {
    const scope = { gone: new AbortController().signal } as unknown as ApiScope;
    const times: number[] = [];
    const delivery = {
      saveAnswers: {
        mutate: () => {
          const n = times.length;
          times.push(Date.now());
          if (n === 1) return Promise.reject(httpError(status, code, reason));
          if (n > 20) return new Promise(() => undefined);
          return Promise.reject(new TypeError('Network unreachable'));
        },
      },
    };
    const acquired = acquireQueue(
      { scope, accountId: 'u1', attemptId: 'a1', delivery: delivery as never },
      view(),
    );
    if ('refused' in acquired) throw new Error('refused');
    const { entry } = acquired;
    entry.attach(vi.fn());
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await steps(1, 10);
    // The first online save, refused. A second event comes in the same breath: queued.
    entry.queue.reconnected();
    entry.queue.reconnected();
    await steps(1, 0);
    expect(times).toHaveLength(2);
    // Long enough that the delayed send, and every normal retry, would have gone.
    await steps(60, 1_000);
    expect(times).toHaveLength(2);
    const snap = entry.queue.getSnapshot();
    expect(snap.wiped).toBe(true);
    expect(snap.answers).toEqual({});
    expect(entry.view.content.items).toEqual([]);
    expect(entry.current().answers).toEqual({});
  });
});

describe('an unreachable save while the deadline moves between passed and a few ms ahead', () => {
  it('does not reset its wait or its retry limit', async () => {
    const { entry, times } = moving('lost', () => 5);
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await steps(22, 50);
    for (let i = 0; i < 100; i += 1) {
      await act(async () => {
        entry.observe(
          progress({
            revision: 20 + i,
            serverNow: at(0),
            dueAt: at(i % 2 === 0 ? 5 : -5),
            cutoffAt: at(5_000),
          }) as never,
        );
        await vi.advanceTimersByTimeAsync(20);
      });
    }
    await steps(600, 1_000);
    expect(times.length).toBeLessThanOrEqual(16);
    // The short waits near the cutoff stay: no two sends closer than the urgent wait, except the
    // one final send.
    expect(gaps(times).filter((gap) => gap < 500).length).toBeLessThanOrEqual(1);
    // Saving has stopped: by the retry limit, or (round 13) because the cutoff came, since this
    // run lasts far longer than the cutoff at 6 s. Either way nothing more is sent.
    const snap = entry.queue.getSnapshot();
    expect(snap.gaveUp || snap.cutoffStopped).toBe(true);
  });
});

describe('looking at a deadline that has passed, again and again', () => {
  it('does not send an unreachable save again for every look', async () => {
    const { entry, count } = setup(() => 'lose');
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await act(() => vi.advanceTimersByTimeAsync(1_100));
    const before = count();
    await looks(entry, 20);
    // No time passed, so no wait was over: the looks may not have sent anything.
    expect(count()).toBe(before);
  });

  it('does not start the retry limit over for every look', async () => {
    const { entry, count } = setup(() => 'lose');
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await act(() => vi.advanceTimersByTimeAsync(1_100));
    for (let round = 0; round < 40; round += 1) {
      await looks(entry, 1, 100 + round);
      await act(() => vi.advanceTimersByTimeAsync(600));
    }
    // The limit is a fixed number of retries, then it waits for the person.
    expect(count()).toBeLessThanOrEqual(16);
  });

  it('does not send a save the server never settles again for every look', async () => {
    const { entry, count } = setup(() => 'unsettled');
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await act(() => vi.advanceTimersByTimeAsync(1_100));
    await looks(entry, 30);
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    expect(count()).toBeLessThanOrEqual(10);
  });
});
