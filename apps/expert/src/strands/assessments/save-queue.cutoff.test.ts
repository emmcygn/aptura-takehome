/*
 * Round 13, P3 and P4, queue only. Nothing is sent at or after the cutoff, and normal sends just
 * before it still work. The queue asks a live check (`cutoffPassed`) immediately before every send,
 * so a delayed task decides when it runs, not when it was set. The check here reads a fake
 * monotonic clock (`performance.now`), which is separate from `Date`: a test moves `Date` by an
 * hour and nothing changes. Every row is run at -1, 0 and +1 ms around the cutoff.
 *
 * Every mock stops after a fixed number of calls and every run has a fixed number of steps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveQueue, type Progress, type SaveReply, type SaveRequest } from './save-queue';

type A = { type: 'choices'; optionIds: string[] };
const ans = (value: string): A => ({ type: 'choices', optionIds: [value] });

type Sent = {
  at: number;
  request: SaveRequest<A>;
  resolve: (reply: SaveReply<A, Progress<A>>) => void;
  reject: (error: unknown) => void;
};

/** The cutoff, in fake monotonic milliseconds. */
const T = 60_000;

function world(extra: Record<string, unknown> = {}, cutoff = { at: T }) {
  const sent: Sent[] = [];
  let counter = 0;
  const queue = new SaveQueue<A>({
    initial: { revision: 1, savedAt: null, answers: {} },
    send: (request) =>
      new Promise((resolve, reject) => {
        if (sent.length >= 200) return;
        sent.push({ at: performance.now(), request, resolve, reject });
      }),
    newId: () => `save-${++counter}`,
    isFinal: (error) => error === 'final',
    waitsForSession: (error) => error === 'session',
    cutoffPassed: () => performance.now() >= cutoff.at,
    ...extra,
  });
  return { queue, sent, cutoff };
}

const reply = (
  outcome: SaveReply<A, Progress<A>>['outcome'],
  revision: number,
  values: Record<string, string>,
): SaveReply<A, Progress<A>> => ({
  outcome,
  attempt: {
    revision,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: Object.fromEntries(Object.entries(values).map(([id, v]) => [id, ans(v)])),
  },
});

const settle = () => vi.advanceTimersByTimeAsync(0);
/** Moves the fake monotonic clock to an exact time, firing every timer on the way. */
async function goTo(time: number) {
  const delta = time - performance.now();
  if (delta > 0) await vi.advanceTimersByTimeAsync(delta);
  else await settle();
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

type Row = {
  name: string;
  /** Does the set-up, and the trigger at exactly `at`. Returns the number of sends that came from it. */
  run: (at: number) => Promise<number>;
};

const rows: Row[] = [
  {
    name: 'an edit pause that ends',
    run: async (at) => {
      const { queue, sent } = world();
      await goTo(at - 800);
      queue.edit('q1', ans('a'));
      await goTo(T + 10);
      return sent.length;
    },
  },
  {
    name: 'moving between questions (saveSoon)',
    run: async (at) => {
      const { queue, sent } = world({ debounceMs: 30_000 });
      await goTo(T - 5_000);
      queue.edit('q1', ans('a'));
      await goTo(at);
      queue.saveSoon();
      await goTo(T + 10);
      return sent.length;
    },
  },
  {
    name: 'Review (flush)',
    run: async (at) => {
      const { queue, sent } = world({ debounceMs: 30_000 });
      await goTo(T - 5_000);
      queue.edit('q1', ans('a'));
      await goTo(at);
      const result = queue.flush();
      await settle();
      if (at >= T) {
        // It does not hang, and says why nothing was sent.
        await expect(result).resolves.toEqual({ ok: false, reason: 'cutoff' });
      }
      await goTo(T + 10);
      return sent.length;
    },
  },
  {
    name: 'Try again (retryNow)',
    run: async (at) => {
      const { queue, sent } = world({ backoffMs: [50_000] });
      await goTo(T - 5_000);
      queue.edit('q1', ans('a'));
      queue.saveSoon();
      await settle();
      sent[0]!.reject('lost');
      await settle();
      await goTo(at);
      queue.retryNow();
      await goTo(T + 10);
      return sent.length - 1;
    },
  },
  {
    name: 'Keep mine',
    run: async (at) => {
      const { queue, sent } = world();
      await goTo(T - 5_000);
      queue.edit('q1', ans('a'));
      queue.saveSoon();
      await settle();
      sent[0]!.resolve(reply('stale', 3, { q1: 'z' }));
      await settle();
      expect(queue.getSnapshot().conflicts).toHaveLength(1);
      await goTo(at);
      queue.keepMine('q1');
      await goTo(T + 10);
      return sent.length - 1;
    },
  },
  {
    name: 'Use saved, with another answer waiting',
    run: async (at) => {
      const { queue, sent } = world({ debounceMs: 40_000 });
      await goTo(T - 5_000);
      queue.edit('q1', ans('a'));
      queue.saveSoon();
      await settle();
      sent[0]!.resolve(reply('stale', 3, { q1: 'z' }));
      await settle();
      queue.edit('q2', ans('b'));
      await goTo(at);
      queue.useSaved('q1');
      await goTo(T + 10);
      return sent.length - 1;
    },
  },
  {
    name: 'the immediate follow-up after a reply that settles nothing',
    run: async (at) => {
      const { queue, sent } = world();
      await goTo(T - 5_000);
      queue.edit('q1', ans('a'));
      queue.saveSoon();
      await settle();
      await goTo(at);
      sent[0]!.resolve(reply('saved', 2, { q1: 'other' }));
      await settle();
      await goTo(T + 10);
      return sent.length - 1;
    },
  },
  {
    name: 'a retry after a lost reply',
    run: async (at) => {
      const { queue, sent } = world({ backoffMs: [1_000] });
      await goTo(at - 1_000);
      queue.edit('q1', ans('a'));
      queue.saveSoon();
      await settle();
      sent[0]!.reject('lost');
      await goTo(T + 10);
      return sent.length - 1;
    },
  },
  {
    name: 'a wait after a session failure',
    run: async (at) => {
      const { queue, sent } = world();
      await goTo(at - 5_000);
      queue.edit('q1', ans('a'));
      queue.saveSoon();
      await settle();
      sent[0]!.reject('session');
      await goTo(T + 10);
      return sent.length - 1;
    },
  },
  {
    name: 'the final send',
    run: async (at) => {
      const { queue, sent } = world({ debounceMs: 40_000 });
      await goTo(T - 5_000);
      queue.edit('q1', ans('a'));
      await goTo(at);
      queue.finalSend();
      await goTo(T + 10);
      return sent.length;
    },
  },
  {
    name: 'an online event',
    run: async (at) => {
      const { queue, sent } = world({ backoffMs: [50_000] });
      await goTo(T - 5_000);
      queue.edit('q1', ans('a'));
      queue.saveSoon();
      await settle();
      sent[0]!.reject('lost');
      await settle();
      await goTo(at);
      queue.reconnected();
      await goTo(T + 10);
      return sent.length - 1;
    },
  },
  {
    name: 'a delayed online send',
    run: async (at) => {
      const { queue, sent } = world({ backoffMs: [50_000] });
      await goTo(at - 1_000);
      queue.edit('q1', ans('a'));
      queue.saveSoon();
      await settle();
      sent[0]!.reject('lost');
      await settle();
      // The first event sends at once (when allowed). The second is delayed by a second.
      queue.reconnected();
      await settle();
      const first = sent.length;
      sent[first - 1]!.reject('lost');
      await settle();
      queue.reconnected();
      await goTo(T + 10);
      return sent.length - first;
    },
  },
];

describe.each(rows)('P3/P4: $name', (row) => {
  it('sends at -1 ms', async () => {
    expect(await row.run(T - 1)).toBeGreaterThanOrEqual(1);
  });
  it('sends nothing at 0 ms', async () => {
    expect(await row.run(T)).toBe(0);
  });
  it('sends nothing at +1 ms', async () => {
    expect(await row.run(T + 1)).toBe(0);
  });
});

describe('a save that is running when the cutoff comes', () => {
  it('finishes normally, and nothing after it is sent', async () => {
    const { queue, sent } = world();
    await goTo(T - 100);
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    // An edit while it runs, which would normally go next.
    queue.edit('q2', ans('b'));
    await goTo(T + 100);
    sent[0]!.resolve(reply('saved', 2, { q1: 'a' }));
    await settle();
    expect(queue.getSnapshot().revision).toBe(2);
    await goTo(T + 60_000);
    expect(sent).toHaveLength(1);
    // The edit that never went out is left as unsaved work, and the queue says it was stopped.
    expect(queue.getSnapshot().dirty).toBe(true);
    expect(queue.getSnapshot().cutoffStopped).toBe(true);
  });

  it.each([
    ['saved', reply('saved', 2, { q1: 'a' }), 0],
    // Another tab's save came first. What is left needs a choice, so nothing else is sent, and
    // only these flags tell the entry that the work is not waiting for anything.
    ['stale, with only a conflict left', reply('stale', 3, { q1: 'z' }), 1],
  ] as const)(
    'a retry answered after the cutoff (%s) is no longer retrying',
    async (_name, answer, conflicts) => {
      const { queue, sent } = world({ backoffMs: [1_000] });
      await goTo(T - 1_100);
      queue.edit('q1', ans('a'));
      queue.saveSoon();
      await settle();
      sent[0]!.reject('lost');
      await goTo(T - 50);
      expect(sent).toHaveLength(2);
      expect(queue.getSnapshot().retrying).toBe(true);
      await goTo(T + 100);
      sent[1]!.resolve(answer);
      await settle();
      const snap = queue.getSnapshot();
      expect(snap.conflicts).toHaveLength(conflicts);
      expect(snap.dirty).toBe(conflicts > 0);
      expect(snap.retrying).toBe(false);
      expect(snap.gaveUp).toBe(false);
      await goTo(T + 60_000);
      expect(sent).toHaveLength(2);
    },
  );

  it('with no answer: the uncertain request keeps its ID and contents, and is not sent again', async () => {
    const { queue, sent } = world({ backoffMs: [1_000] });
    await goTo(T - 3_000);
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    sent[0]!.reject('lost');
    await goTo(T + 10);
    // The retry that was waiting for T-2000 went out; it too got no answer.
    const total = sent.length;
    sent[total - 1]!.reject('lost');
    await goTo(T + 60_000);
    expect(sent).toHaveLength(total);
    const ids = new Set(sent.map((item) => item.request.saveId));
    expect(ids.size).toBe(1);
  });
});

describe('a clock error and a browser clock change', () => {
  it('a jump of Date, forwards or back, changes nothing: only the monotonic clock counts', async () => {
    const { queue, sent } = world();
    await goTo(T - 5_000);
    queue.edit('q1', ans('a'));
    vi.setSystemTime(Date.now() + 3_600_000);
    queue.saveSoon();
    await settle();
    expect(sent).toHaveLength(1);
    sent[0]!.reject('lost');
    await settle();
    vi.setSystemTime(Date.now() - 7_200_000);
    await goTo(T + 1);
    // The normal retries before the cutoff went out. After it, Try again sends nothing, whatever
    // `Date` says.
    const before = sent.length;
    expect(sent.every((item) => item.at < T)).toBe(true);
    queue.retryNow();
    await settle();
    expect(sent).toHaveLength(before);
  });
});

describe('extra time', () => {
  it('restarts only work the cutoff stopped, with the same request, and gives no final send', async () => {
    const { queue, sent, cutoff } = world({ backoffMs: [1_000] });
    await goTo(T - 3_000);
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    sent[0]!.reject('lost');
    // The retry at T-2000, and then T-1000 in a row, each lost; the cutoff then stops the rest.
    let answered = 1;
    for (let step = 0; step < 6; step += 1) {
      await goTo(performance.now() + 1_000);
      while (answered < sent.length) {
        sent[answered]!.reject('lost');
        answered += 1;
        await settle();
      }
    }
    await goTo(T + 1_000);
    expect(queue.getSnapshot().cutoffStopped).toBe(true);
    const stopped = sent.length;
    const first = sent[0]!.request;
    // An older-looking read that carries no extra time does nothing.
    queue.resumeAfterExtraTime();
    await settle();
    expect(sent).toHaveLength(stopped);
    // Extra time: the cutoff moves a minute later. The work goes again, the same request.
    cutoff.at = T + 60_000;
    queue.resumeAfterExtraTime();
    await settle();
    expect(sent).toHaveLength(stopped + 1);
    expect(sent[stopped]!.request).toEqual(first);
    expect(queue.getSnapshot().cutoffStopped).toBe(false);
    // The final send was not given back.
    queue.finalSend();
    await settle();
    expect(sent).toHaveLength(stopped + 1);
  });

  it('does not restart a final error, saving that gave up, or conflict-only work', async () => {
    // Final error.
    const a = world({}, { at: T });
    await goTo(T - 2_000);
    a.queue.edit('q1', ans('a'));
    a.queue.saveSoon();
    await settle();
    a.sent[0]!.reject('final');
    await settle();
    a.cutoff.at = T + 60_000;
    a.queue.resumeAfterExtraTime();
    await settle();
    expect(a.sent).toHaveLength(1);
    // Conflict only.
    const b = world({}, { at: T + 100_000 });
    await goTo(T + 70_000);
    b.queue.edit('q1', ans('a'));
    b.queue.saveSoon();
    await settle();
    b.sent[0]!.resolve(reply('stale', 3, { q1: 'z' }));
    await settle();
    expect(b.queue.getSnapshot().conflicts).toHaveLength(1);
    b.cutoff.at = T + 200_000;
    b.queue.resumeAfterExtraTime();
    await settle();
    expect(b.sent).toHaveLength(1);
  });
});
