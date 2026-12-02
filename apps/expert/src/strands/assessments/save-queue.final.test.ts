/*
 * The automatic final send (`finalSend`) and the limited `online` send (`reconnected`).
 *
 * These tests use methods that did not exist before this round, so they could not be run on the old
 * code in a way that shows a bug: there they would only fail on a missing method. The behaviour
 * they protect, a moving deadline sending saves without a limit, is shown failing on the old code
 * by `attempt-queues.loops.test.tsx`.
 *
 * Every mock stops answering after a fixed number of calls and every run has a fixed number of steps.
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

function setup(options: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  let counter = 0;
  const queue = new SaveQueue<A>({
    initial: { revision: 1, savedAt: null, answers: {} },
    send: (request) =>
      new Promise((resolve, reject) => {
        // A hard stop: past this the mock never answers and records nothing.
        if (sent.length >= 200) return;
        sent.push({ at: Date.now(), request, resolve, reject });
      }),
    newId: () => `save-${++counter}`,
    isFinal: (error) => error === 'final',
    ...options,
  });
  return { queue, sent };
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
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the automatic final send', () => {
  it('starts once before the first edit, and once only', async () => {
    const { queue, sent } = setup();
    queue.finalSend();
    queue.finalSend();
    await settle();
    // Nothing to send, so nothing goes out, and that was the one use.
    expect(sent).toHaveLength(0);
    queue.edit('q1', ans('a'));
    queue.lock();
    queue.finalSend();
    await settle();
    // The edit allowed one more.
    expect(sent).toHaveLength(1);
  });

  it('is allowed once after each accepted edit that changes an answer, and not by anything else', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.finalSend();
    await settle();
    expect(sent).toHaveLength(1);
    // A lost reply: the same save waits to be sent again.
    sent[0]?.reject(new Error('lost'));
    await settle();
    // None of these gives another final send, or changes the wait.
    queue.finalSend();
    queue.unlock();
    queue.lock();
    queue.finalSend();
    queue.setUrgent(true);
    queue.finalSend();
    await settle();
    expect(sent).toHaveLength(1);
    // The same value again is not a change.
    queue.edit('q1', ans('a'));
    queue.finalSend();
    await settle();
    expect(sent).toHaveLength(1);
  });

  it('is allowed again by a new edit, after extra time unlocks the queue', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.lock();
    queue.finalSend();
    await settle();
    expect(sent).toHaveLength(1);
    sent[0]?.resolve(reply('saved', 2, { q1: 'a' }));
    await settle();
    // Edits are refused while locked, so no new final send can be earned.
    expect(queue.edit('q1', ans('b'))).toBe(false);
    queue.finalSend();
    await settle();
    expect(sent).toHaveLength(1);
    // Extra time: unlocked, a new edit is accepted, and it earns its own final send.
    queue.unlock();
    queue.edit('q1', ans('b'));
    queue.lock();
    queue.finalSend();
    await settle();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.request.baseRevision).toBe(2);
  });

  it('counts a save that is already running, and neither it nor its reply allows another', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    expect(sent).toHaveLength(1);
    queue.finalSend();
    queue.finalSend();
    await settle();
    expect(sent).toHaveLength(1);
    // Its reply settles nothing: the normal follow-up rules apply, not another final send.
    sent[0]?.resolve(reply('saved', 2, {}));
    await settle();
    for (let i = 0; i < 40; i += 1) {
      queue.finalSend();
      await later(1_000);
      const last = sent[sent.length - 1];
      if (last && sent.length < 30) last.resolve(reply('saved', 2 + i, {}));
    }
    // A fixed number: the immediate send again, then waits that grow, then it stops.
    expect(sent.length).toBeLessThanOrEqual(7);
    expect(queue.getSnapshot().gaveUp).toBe(true);
  });

  it('is not given back by Try again or Review, which keep working', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.finalSend();
    await settle();
    sent[0]?.reject(new Error('lost'));
    await settle();
    queue.retryNow();
    await settle();
    expect(sent).toHaveLength(2);
    // Same ID and contents: the first send may have got through.
    expect(sent[1]?.request).toEqual(sent[0]?.request);
    sent[1]?.reject(new Error('lost'));
    await settle();
    void queue.flush();
    await settle();
    expect(sent).toHaveLength(3);
    expect(sent[2]?.request).toEqual(sent[0]?.request);
    queue.finalSend();
    await settle();
    expect(sent).toHaveLength(3);
  });
});

/*
 * The final send while a save is already running: it counts as the final send, sends nothing
 * itself, and neither it nor any result of that save allows another. One row for each result.
 * The real `wipeOn`, `waitsForSession` and `delayFor` options are used where the result needs them.
 * Each row has a fixed number of steps, and every send after the first is answered the same way (or
 * not at all for the timeout), so nothing can run on.
 */
describe('the final send while a save is running, one row for each result', () => {
  type Row = {
    name: string;
    answer: ((item: Sent, n: number) => void) | null;
    /** The most sends there may be after 30 seconds, and the fewest. */
    most: number;
    least: number;
    stopsForGood?: 'wiped' | 'closed' | 'failure';
  };
  const rows: Row[] = [
    {
      name: 'matching saved',
      answer: (item) => item.resolve(reply('saved', 2, { q1: 'a' })),
      most: 1,
      least: 1,
    },
    {
      name: 'different saved',
      answer: (item, n) => item.resolve(reply('saved', 2 + n, { q1: 'x' })),
      most: 6,
      least: 2,
    },
    {
      name: 'stale',
      answer: (item, n) => item.resolve(reply('stale', 2 + n, {})),
      most: 6,
      least: 2,
    },
    {
      name: 'closed',
      answer: (item) => item.resolve(reply('closed', 2, {})),
      most: 1,
      least: 1,
      stopsForGood: 'closed',
    },
    {
      name: 'access_ended',
      answer: (item) => item.resolve(reply('access_ended', 2, {})),
      most: 1,
      least: 1,
      stopsForGood: 'closed',
    },
    { name: 'temporary error', answer: (item) => item.reject('temp'), most: 8, least: 2 },
    { name: 'lost reply', answer: (item) => item.reject('lost'), most: 8, least: 2 },
    { name: 'timeout', answer: null, most: 3, least: 2 },
    {
      name: 'final error',
      answer: (item) => item.reject('final'),
      most: 1,
      least: 1,
      stopsForGood: 'failure',
    },
    { name: 'session wait', answer: (item) => item.reject('session'), most: 7, least: 2 },
    {
      name: 'refusal',
      answer: (item) => item.reject('refused'),
      most: 1,
      least: 1,
      stopsForGood: 'wiped',
    },
  ];

  it.each(rows)('$name', async (row) => {
    const { queue, sent } = setup({
      wipeOn: (error: unknown) => error === 'refused',
      waitsForSession: (error: unknown) => error === 'session',
      delayFor: (error: unknown) => (error === 'temp' ? 2_000 : undefined),
    });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    expect(sent).toHaveLength(1);
    // The save is running. The final send is used up by it, and sends nothing.
    queue.finalSend();
    queue.finalSend();
    await settle();
    expect(sent).toHaveLength(1);
    const first = sent[0]!.request;
    let answered = 0;
    for (let step = 0; step < 30; step += 1) {
      while (answered < sent.length && answered < 50) {
        const item = sent[answered]!;
        const n = answered;
        answered += 1;
        row.answer?.(item, n);
        await settle();
      }
      await later(1_000);
      // Nothing, whatever the result, allows another final send.
      queue.finalSend();
    }
    expect(sent.length).toBeLessThanOrEqual(row.most);
    expect(sent.length).toBeGreaterThanOrEqual(row.least);
    // Every gap after the first send again is a real wait.
    const gapList = sent.slice(1).map((item, i) => item.at - sent[i]!.at);
    expect(gapList.slice(1).every((gap) => gap >= 900)).toBe(true);
    // A save whose result is unknown is sent again unchanged, never as a new request.
    if (['temporary error', 'lost reply', 'timeout', 'session wait'].includes(row.name)) {
      expect(sent.every((item) => item.request.saveId === first.saveId)).toBe(true);
    }
    const snap = queue.getSnapshot();
    if (row.stopsForGood === 'wiped') expect(snap.wiped).toBe(true);
    if (row.stopsForGood === 'closed') expect(snap.closed).not.toBeNull();
    if (row.stopsForGood === 'failure') expect(snap.failure).toBe('final');
    // Nothing is reset: Try again still works for what can still be sent.
    const total = sent.length;
    queue.retryNow();
    await settle();
    if (row.stopsForGood === 'wiped' || row.stopsForGood === 'closed') {
      expect(sent).toHaveLength(total);
    } else {
      expect(sent.length).toBeGreaterThanOrEqual(total);
    }
  });
});

/*
 * An `online` event while a save is running, with each result of that save. It does not cancel the
 * save, send it twice, reset a count or add a save: the run with the event is compared with the same
 * run without it, send by send and gap by gap. The final send is used once in both.
 */
describe('an online event while a save is running, one row for each result', () => {
  type Row = { name: string; answer: ((item: Sent, n: number) => void) | null };
  const rows: Row[] = [
    { name: 'matching saved', answer: (item) => item.resolve(reply('saved', 2, { q1: 'a' })) },
    {
      name: 'different saved',
      answer: (item, n) => item.resolve(reply('saved', 2 + n, { q1: 'x' })),
    },
    { name: 'stale', answer: (item, n) => item.resolve(reply('stale', 2 + n, {})) },
    { name: 'closed', answer: (item) => item.resolve(reply('closed', 2, {})) },
    { name: 'access_ended', answer: (item) => item.resolve(reply('access_ended', 2, {})) },
    { name: 'temporary error', answer: (item) => item.reject('temp') },
    { name: 'lost reply', answer: (item) => item.reject('lost') },
    { name: 'timeout', answer: null },
    { name: 'final error', answer: (item) => item.reject('final') },
    { name: 'session wait', answer: (item) => item.reject('session') },
    { name: 'refusal', answer: (item) => item.reject('refused') },
  ];

  async function run(row: Row, withEvent: boolean) {
    const { queue, sent } = setup({
      wipeOn: (error: unknown) => error === 'refused',
      waitsForSession: (error: unknown) => error === 'session',
      delayFor: (error: unknown) => (error === 'temp' ? 2_000 : undefined),
    });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    await later(200);
    if (withEvent) queue.reconnected();
    await later(300);
    // The save is still running: the event changed nothing.
    expect(sent).toHaveLength(1);
    let answered = 0;
    for (let step = 0; step < 30; step += 1) {
      while (answered < sent.length && answered < 50) {
        const item = sent[answered]!;
        const n = answered;
        answered += 1;
        row.answer?.(item, n);
        await settle();
      }
      await later(1_000);
      queue.finalSend();
    }
    const snap = queue.getSnapshot();
    return {
      times: sent.map((item) => item.at - sent[0]!.at),
      ids: sent.map((item) => item.request.saveId),
      flags: [snap.gaveUp, snap.wiped, snap.closed !== null, snap.failure !== null, snap.dirty],
    };
  }

  it.each(rows)('$name', async (row) => {
    const without = await run(row, false);
    const withEvent = await run(row, true);
    // Same sends, at the same times, with the same request IDs, and the same state at the end.
    expect(withEvent.times).toEqual(without.times);
    expect(withEvent.ids).toEqual(without.ids);
    expect(withEvent.flags).toEqual(without.flags);
    expect(without.times.length).toBeLessThanOrEqual(8);
  });
});

/*
 * The one try an `online` event allows after saving has stopped stops saving again at once if it
 * gets no answer. Only that automatic try may do this: if the person edits, uses Try again or
 * uses Review (`flush`) while it is running, a lost result goes back to the normal rules. Saving
 * stopped here because replies kept settling nothing, so no retry has been counted, and under the
 * normal rules a lost result means a retry after the normal wait, with the same request.
 */
describe('an online try, and the person acting while it runs', () => {
  const errors = [
    { name: 'lost reply', answer: (item: Sent) => item.reject('lost'), wait: 3_000 },
    { name: 'timeout', answer: null, wait: 15_000 + 3_000 },
    { name: 'session wait', answer: (item: Sent) => item.reject('session'), wait: 5_000 },
    { name: 'temporary error', answer: (item: Sent) => item.reject('temp'), wait: 4_000 },
  ];

  async function stoppedByNothing() {
    const made = setup({
      backoffMs: [3_000],
      maxAnswers: 1,
      waitsForSession: (error: unknown) => error === 'session',
      delayFor: (error: unknown) => (error === 'temp' ? 4_000 : undefined),
    });
    const { queue, sent } = made;
    queue.edit('q1', ans('a'));
    queue.finalSend();
    await settle();
    let answered = 0;
    for (let step = 0; step < 14; step += 1) {
      while (answered < sent.length && answered < 100) {
        const item = sent[answered];
        answered += 1;
        item?.resolve(reply('saved', 1 + answered, { q1: 'other' }));
        await settle();
      }
      await later(5_000);
    }
    expect(queue.getSnapshot().gaveUp).toBe(true);
    return made;
  }

  const actions: Array<[string, (queue: SaveQueue<A>) => void]> = [
    ['an accepted edit', (queue) => void queue.edit('q1', ans('b'))],
    ['Try again', (queue) => queue.retryNow()],
    ['Review (flush)', (queue) => void queue.flush()],
  ];

  describe.each(actions)('%s while the try is running', (_name, act) => {
    it.each(errors)('a $name goes back to the normal rules', async (error) => {
      const { queue, sent } = await stoppedByNothing();
      const base = sent.length;
      queue.reconnected();
      await settle();
      expect(sent).toHaveLength(base + 1);
      act(queue);
      await settle();
      // The running save is neither cancelled nor sent twice.
      expect(sent).toHaveLength(base + 1);
      if (error.answer) error.answer(sent[base]!);
      else await later(15_000);
      await settle();
      // The normal rules: a retry is waiting, so saving has not stopped, and the retry comes after
      // the normal wait.
      expect(queue.getSnapshot().gaveUp).toBe(false);
      const waited = error.answer ? error.wait : error.wait - 15_000;
      await later(waited - 1);
      expect(sent).toHaveLength(base + 1);
      await later(1);
      expect(sent).toHaveLength(base + 2);
      expect(sent[base + 1]?.request).toEqual(sent[base]?.request);
    });
  });

  // After an edit, a normal retry can be waiting. The queue has not given up then, so `online` sends
  // that retry early. It must not mark it as the one try, which would stop the next normal retry.
  it('after an edit, an online event sends the waiting retry, and a later loss still gets its retry', async () => {
    const { queue, sent } = await stoppedByNothing();
    const base = sent.length;
    queue.edit('q1', ans('b'));
    queue.saveSoon();
    await settle();
    expect(sent).toHaveLength(base + 1);
    sent[base]!.reject('lost');
    await settle();
    const gaveUp = queue.getSnapshot().gaveUp;
    queue.reconnected();
    await settle();
    expect(sent).toHaveLength(base + 2);
    // A retry was waiting, so nothing should have said that saving had stopped.
    expect(gaveUp).toBe(false);
    sent[base + 1]!.reject('lost');
    await later(2_999);
    expect(sent).toHaveLength(base + 2);
    await later(1);
    expect(sent).toHaveLength(base + 3);
    // Each send is the same uncertain request, and losing the next one does not stop retries either.
    expect(sent[base + 1]?.request).toEqual(sent[base]?.request);
    expect(sent[base + 2]?.request).toEqual(sent[base]?.request);
    sent[base + 2]!.reject('lost');
    await later(3_000);
    expect(sent).toHaveLength(base + 4);
  });

  describe('with nothing, or an edit that changes nothing or is refused', () => {
    const quiet: Array<[string, (queue: SaveQueue<A>) => void]> = [
      ['nothing', () => undefined],
      // The answer the person typed is `a`: the same value again changes nothing.
      ['an identical edit', (queue) => void queue.edit('q1', ans('a'))],
      ['a refused edit', (queue) => void queue.edit('q2', ans('z'))],
    ];
    describe.each(quiet)('%s', (_name, act) => {
      it.each(errors)('a $name still stops after the one try', async (error) => {
        const { queue, sent } = await stoppedByNothing();
        const base = sent.length;
        queue.reconnected();
        await settle();
        expect(sent).toHaveLength(base + 1);
        act(queue);
        if (error.answer) error.answer(sent[base]!);
        else await later(15_000);
        await later(60_000);
        expect(sent).toHaveLength(base + 1);
        expect(queue.getSnapshot().gaveUp).toBe(true);
      });
    });
  });
});

describe('replies that come out of order, under the current rule', () => {
  it('a late reply to a send that was given up on is ignored, and allows no extra send', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    // No answer: after 15 seconds the queue stops waiting, and sends the same save again.
    await later(15_000);
    await later(1_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.request).toEqual(sent[0]?.request);
    // The first send's reply arrives now. It is from a send that was given up on: ignored.
    sent[0]?.resolve(reply('saved', 2, { q1: 'a' }));
    await settle();
    expect(queue.getSnapshot().dirty).toBe(true);
    expect(sent).toHaveLength(2);
    // The second one's reply is the one that counts.
    sent[1]?.resolve(reply('saved', 2, { q1: 'a' }));
    await settle();
    expect(queue.getSnapshot().dirty).toBe(false);
    queue.finalSend();
    await later(60_000);
    expect(sent).toHaveLength(2);
  });
});

describe('the edit callback', () => {
  function counted(extra: Record<string, unknown> = {}) {
    const calls = { n: 0 };
    const made = setup({ onEdit: () => (calls.n += 1), ...extra });
    return { ...made, calls };
  }

  it('is called once for each accepted change, and A to B to A is two', () => {
    const { queue, calls } = counted();
    queue.edit('q1', ans('a'));
    expect(calls.n).toBe(1);
    queue.edit('q1', ans('b'));
    queue.edit('q1', ans('a'));
    expect(calls.n).toBe(3);
  });

  it('is not called for an identical edit, a refused edit, or an edit after the queue is locked', () => {
    const { queue, calls } = counted({ maxAnswers: 1 });
    queue.edit('q1', ans('a'));
    expect(calls.n).toBe(1);
    queue.edit('q1', ans('a'));
    // A second question is over the limit: refused.
    expect(queue.edit('q2', ans('a'))).toBe(false);
    expect(calls.n).toBe(1);
    queue.lock();
    queue.edit('q1', ans('b'));
    expect(calls.n).toBe(1);
  });

  // `useSaved` can never "change nothing" for a conflict that is still there: a conflict whose
  // saved answer matches the person's is removed first. So the only no-change case is a conflict
  // that is not there, which does nothing.
  it('is not called for a conflict choice when there is no such conflict', () => {
    const { queue, calls } = counted();
    queue.useSaved('nope');
    queue.keepMine('nope');
    expect(calls.n).toBe(0);
  });

  it('is not called for a load or the server answers taken in', async () => {
    const { queue, calls } = counted();
    queue.adoptServer({ revision: 5, savedAt: null, answers: { q9: ans('z') } });
    await settle();
    expect(calls.n).toBe(0);
  });

  it('is called for useSaved when it changes the answer, not for keepMine, and gives no final send', async () => {
    const { queue, sent, calls } = counted();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    sent[0]?.resolve(reply('stale', 3, { q1: 'z' }));
    await settle();
    expect(queue.getSnapshot().conflicts).toHaveLength(1);
    // The one final send is used here.
    queue.finalSend();
    await settle();
    const used = sent.length;
    const before = calls.n;
    queue.keepMine('q1');
    expect(calls.n).toBe(before);
    // Again a conflict, and this time the saved answer is taken.
    await later(1_000);
    const last = sent[sent.length - 1];
    last?.resolve(reply('stale', 5, { q1: 'y' }));
    await settle();
    expect(queue.getSnapshot().conflicts).toHaveLength(1);
    queue.useSaved('q1');
    expect(calls.n).toBe(before + 1);
    expect(queue.getSnapshot().answers['q1']).toEqual(ans('y'));
    queue.finalSend();
    await settle();
    // useSaved did not give back the final send.
    expect(sent.length).toBeLessThanOrEqual(used + 2);
  });
});

describe('online events', () => {
  async function waitingToRetry() {
    const made = setup();
    made.queue.edit('q1', ans('a'));
    made.queue.saveSoon();
    await settle();
    made.sent[0]?.reject(new Error('lost'));
    await settle();
    expect(made.queue.getSnapshot().retrying).toBe(true);
    return made;
  }

  it('sends the waiting save once, at once, and counts close events as one delayed send', async () => {
    const { queue, sent } = await waitingToRetry();
    queue.reconnected();
    await settle();
    expect(sent).toHaveLength(2);
    // The same request, as always for an uncertain save.
    expect(sent[1]?.request).toEqual(sent[0]?.request);
    sent[1]?.reject(new Error('lost'));
    await settle();
    for (let i = 0; i < 10; i += 1) queue.reconnected();
    await later(500);
    expect(sent).toHaveLength(2);
    // One delayed send when the second is up: at most one a second.
    await later(600);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.at - sent[1]!.at).toBeGreaterThanOrEqual(1_000);
  });

  // Each way saving can stop. Then one event sends one save, and nothing sends at 999 ms, one save
  // at 1,000 ms for the delayed event, and no more at 1,001 ms without another event. The normal
  // retry wait is a minute where it can be set, so only `online` can cause the sends.
  describe.each([
    ['the retries ran out', 'retries'],
    ['the session waits ran out', 'session'],
    ['replies kept settling nothing', 'nothing'],
  ] as const)('after %s', (_name, cause) => {
    async function stoppedFor() {
      const made = setup({
        maxRetries: 1,
        backoffMs: [60_000],
        waitsForSession: (error: unknown) => error === 'session',
      });
      const { queue, sent } = made;
      queue.edit('q1', ans('a'));
      queue.finalSend();
      await settle();
      let answered = 0;
      const steps = cause === 'session' ? 130 : 40;
      for (let step = 0; step < steps; step += 1) {
        while (answered < sent.length && answered < 150) {
          const item = sent[answered];
          answered += 1;
          if (cause === 'nothing') item?.resolve(reply('saved', 1 + answered, { q1: 'other' }));
          else item?.reject(cause === 'session' ? 'session' : new Error('lost'));
          await settle();
        }
        // The follow-up waits use the same long wait here, so a step is a minute.
        await later(cause === 'session' ? 5_000 : 60_000);
      }
      expect(queue.getSnapshot().gaveUp).toBe(true);
      return { ...made, answered: () => answered };
    }
    const loseOrSettleNothing = (item: Sent | undefined) =>
      cause === 'nothing'
        ? item?.resolve(reply('saved', 500, { q1: 'other' }))
        : item?.reject(cause === 'session' ? 'session' : new Error('lost'));

    it('one event sends one save, the same request, and stops again whatever comes back', async () => {
      const { queue, sent } = await stoppedFor();
      const stopped = sent.length;
      queue.reconnected();
      await settle();
      expect(sent).toHaveLength(stopped + 1);
      // A save whose result is unknown is sent again unchanged. After replies that settled
      // nothing the server answered, so it is a new request with the same changes.
      if (cause === 'nothing') {
        expect(sent[stopped]?.request.changes).toEqual(sent[0]?.request.changes);
      } else expect(sent[stopped]?.request).toEqual(sent[0]?.request);
      loseOrSettleNothing(sent[stopped]);
      await later(60_000);
      // No retry, no follow-up and no timer sends again without another event.
      expect(sent).toHaveLength(stopped + 1);
      expect(queue.getSnapshot().gaveUp).toBe(true);
      queue.finalSend();
      await later(1_000);
      expect(sent).toHaveLength(stopped + 1);
    });

    it('a delayed event sends nothing at 999 ms, one save at 1,000 ms, and nothing more at 1,001 ms', async () => {
      const { queue, sent } = await stoppedFor();
      const stopped = sent.length;
      queue.reconnected();
      await settle();
      const first = sent[stopped];
      expect(first).toBeDefined();
      loseOrSettleNothing(first);
      await later(100);
      queue.reconnected();
      queue.reconnected();
      await later(899);
      expect(sent).toHaveLength(stopped + 1);
      await later(1);
      expect(sent).toHaveLength(stopped + 2);
      expect(sent[stopped + 1]!.at - first!.at).toBe(1_000);
      loseOrSettleNothing(sent[stopped + 1]);
      await later(1);
      expect(sent).toHaveLength(stopped + 2);
      await later(60_000);
      expect(sent).toHaveLength(stopped + 2);
    });

    it('a page hidden and shown, then the next page, change nothing about the gap', async () => {
      const { queue, sent } = await stoppedFor();
      const stopped = sent.length;
      queue.reconnected();
      await settle();
      loseOrSettleNothing(sent[stopped]);
      await later(300);
      queue.cancelOnline();
      queue.reconnected();
      await later(600);
      expect(sent).toHaveLength(stopped + 1);
      await later(100);
      expect(sent).toHaveLength(stopped + 2);
      loseOrSettleNothing(sent[stopped + 1]);
      // Hidden before the next one is due: it goes, and no event comes back.
      queue.reconnected();
      queue.cancelOnline();
      await later(60_000);
      expect(sent).toHaveLength(stopped + 2);
    });
  });

  it('sends one save for each event after the retries ran out, and starts no new set of retries', async () => {
    const { queue, sent } = setup({ maxRetries: 2 });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    let answered = 0;
    // Every send is lost. Twenty seconds at a time is longer than all the normal waits.
    const loseAll = async () => {
      for (let i = 0; i < 6; i += 1) {
        while (answered < sent.length) {
          sent[answered]?.reject(new Error('lost'));
          answered += 1;
          await settle();
        }
        await later(5_000);
      }
    };
    await loseAll();
    expect(queue.getSnapshot().gaveUp).toBe(true);
    const stopped = sent.length;
    const starts: number[] = [];
    for (let event = 0; event < 4; event += 1) {
      const before = sent.length;
      queue.reconnected();
      await settle();
      // The restart is the send this event caused, and the same request as before.
      expect(sent.length).toBe(before + 1);
      expect(sent[before]?.request).toEqual(sent[0]?.request);
      starts.push(sent[before]!.at);
      await loseAll();
      // One event gives one save, and when it is lost saving stops again: no retries follow.
      expect(sent.length - before).toBe(1);
      expect(queue.getSnapshot().gaveUp).toBe(true);
    }
    expect(sent.length).toBe(stopped + 4);
    // At least a second between the sends the events caused.
    for (let i = 1; i < starts.length; i += 1) {
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1_000);
    }
  });

  it('after replies that settle nothing, an event causes one save, not another full set, and gives back no final send', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    // The one final send is used here, at the start.
    queue.finalSend();
    await settle();
    let answered = 0;
    const answerAll = async () => {
      while (answered < sent.length && answered < 100) {
        const item = sent[answered];
        answered += 1;
        item?.resolve(reply('saved', 1 + answered, { q1: 'other' }));
        await settle();
      }
    };
    for (let step = 0; step < 40; step += 1) {
      await answerAll();
      await later(1_000);
    }
    expect(queue.getSnapshot().gaveUp).toBe(true);
    const stopped = sent.length;
    const times: number[] = [];
    for (let event = 0; event < 3; event += 1) {
      queue.reconnected();
      await answerAll();
      await later(1_500);
      times.push(sent[sent.length - 1]!.at);
      // The follow-up count is kept, so one reply that settles nothing stops it again.
      expect(queue.getSnapshot().gaveUp).toBe(true);
      expect(sent.length).toBe(stopped + event + 1);
    }
    for (let i = 1; i < times.length; i += 1) {
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(1_000);
    }
    queue.finalSend();
    await later(3_000);
    expect(sent.length).toBe(stopped + 3);
  });

  // The limit is on saves `online` causes. A reply that settles nothing still gets the one normal
  // immediate follow-up that any such reply gets, so here one event is followed by one more send,
  // at no gap. That follow-up is not caused by `online`, and it is not hidden or changed.
  it('a reply to the online save that settles nothing gets the one normal immediate follow-up', async () => {
    const { queue, sent } = setup({ maxRetries: 1 });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    for (let step = 0; step < 6; step += 1) {
      sent[sent.length - 1]?.reject(new Error('lost'));
      await later(5_000);
    }
    expect(queue.getSnapshot().gaveUp).toBe(true);
    const stopped = sent.length;
    queue.reconnected();
    await settle();
    expect(sent).toHaveLength(stopped + 1);
    sent[stopped]?.resolve(reply('saved', 5, { q1: 'other' }));
    await settle();
    expect(sent).toHaveLength(stopped + 2);
    expect(sent[stopped + 1]!.at - sent[stopped]!.at).toBe(0);
    sent[stopped + 1]?.resolve(reply('saved', 6, { q1: 'other' }));
    await later(500);
    // The next one waits, as always.
    expect(sent).toHaveLength(stopped + 2);
  });

  it('restarts after the session waits ran out, once', async () => {
    const { queue, sent } = setup({ waitsForSession: (error: unknown) => error === 'session' });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    let answered = 0;
    for (let step = 0; step < 130; step += 1) {
      while (answered < sent.length && answered < 200) {
        sent[answered]?.reject('session');
        answered += 1;
        await settle();
      }
      await later(5_000);
    }
    expect(queue.getSnapshot().gaveUp).toBe(true);
    const stopped = sent.length;
    queue.reconnected();
    await settle();
    expect(sent.length).toBe(stopped + 1);
    expect(sent[stopped]?.request).toEqual(sent[0]?.request);
    // Lost: saving stops again at once, with no wait and no retry.
    sent[stopped]?.reject('session');
    await later(60_000);
    expect(sent).toHaveLength(stopped + 1);
    expect(queue.getSnapshot().gaveUp).toBe(true);
  });

  it('leaves a running save alone', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    for (let i = 0; i < 5; i += 1) {
      queue.reconnected();
      await later(1_100);
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]?.request.saveId).toBe('save-1');
  });

  it('sends nothing when there is nothing left to send', async () => {
    const { queue, sent } = setup();
    queue.reconnected();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    sent[0]?.resolve(reply('saved', 2, { q1: 'a' }));
    await settle();
    queue.reconnected();
    await later(2_000);
    expect(sent).toHaveLength(1);
  });

  it('does not skip an edit’s pause', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.reconnected();
    await settle();
    expect(sent).toHaveLength(0);
    await later(900);
    expect(sent).toHaveLength(1);
  });

  it('does not retry a final error, and sends nothing once saving has stopped or the queue is closed', async () => {
    const final = setup();
    final.queue.edit('q1', ans('a'));
    final.queue.saveSoon();
    await settle();
    final.sent[0]?.reject('final');
    await settle();
    final.queue.reconnected();
    await later(2_000);
    expect(final.sent).toHaveLength(1);
    expect(final.queue.getSnapshot().failure).toBe('final');

    const closed = setup();
    closed.queue.edit('q1', ans('a'));
    closed.queue.saveSoon();
    await settle();
    closed.sent[0]?.resolve(reply('closed', 2, {}));
    await settle();
    closed.queue.reconnected();
    await later(2_000);
    expect(closed.sent).toHaveLength(1);

    const stopped = await waitingToRetry();
    stopped.queue.stop();
    stopped.queue.reconnected();
    await later(2_000);
    expect(stopped.sent).toHaveLength(1);
  });

  it('sends nothing for a queue with only conflicts', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    // Someone else changed q1 to something else: a conflict, and nothing the person has not decided.
    sent[0]?.resolve(reply('stale', 3, { q1: 'z' }));
    await settle();
    expect(queue.getSnapshot().conflicts).toHaveLength(1);
    queue.reconnected();
    await later(2_000);
    expect(sent).toHaveLength(1);
  });

  it('does not give back the final send when it restarts saving that gave up', async () => {
    const { queue, sent } = setup({ maxRetries: 1 });
    queue.edit('q1', ans('a'));
    queue.finalSend();
    await settle();
    for (let i = 0; i < 4; i += 1) {
      sent[sent.length - 1]?.reject(new Error('lost'));
      await later(5_000);
    }
    expect(queue.getSnapshot().gaveUp).toBe(true);
    const stopped = sent.length;
    queue.reconnected();
    queue.finalSend();
    await settle();
    // Only the one send the event caused: the final send was used at the start.
    expect(sent).toHaveLength(stopped + 1);
  });

  // The normal retry wait is a minute here, so in this test only `online` can cause a send.
  const slow = { backoffMs: [60_000] };

  it('a page shown again inside the second cannot skip the gap, and gets one delayed save', async () => {
    const { queue, sent } = setup(slow);
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    sent[0]?.reject(new Error('lost'));
    await settle();
    queue.reconnected();
    await settle();
    expect(sent).toHaveLength(2);
    sent[1]?.reject(new Error('lost'));
    await settle();
    // The page is hidden and shown again, and the event comes 300 ms after the first online save.
    await later(300);
    queue.cancelOnline();
    queue.reconnected();
    await later(600);
    // 900 ms in: nothing has gone out.
    expect(sent).toHaveLength(2);
    await later(200);
    // 1100 ms in: the one delayed save, a second after the first.
    expect(sent).toHaveLength(3);
    expect(sent[2]!.at - sent[1]!.at).toBeGreaterThanOrEqual(1_000);
    expect(sent[2]?.request).toEqual(sent[0]?.request);
  });

  it('a page hidden before its delayed save is due sends nothing more, however long it waits', async () => {
    const { queue, sent } = setup(slow);
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    sent[0]?.reject(new Error('lost'));
    await settle();
    queue.reconnected();
    await settle();
    sent[1]?.reject(new Error('lost'));
    await settle();
    queue.reconnected();
    queue.cancelOnline();
    await later(50_000);
    // Zero extra: the delayed save went with the page, and the normal wait is a minute.
    expect(sent).toHaveLength(2);
    await later(20_000);
    // The normal retry still comes, under its own limit.
    expect(sent).toHaveLength(3);
  });

  it('is cancelled when the queue is wiped or stopped', async () => {
    const { queue, sent } = await waitingToRetry();
    queue.reconnected();
    await settle();
    sent[1]?.reject(new Error('lost'));
    await settle();
    queue.reconnected();
    queue.wipe();
    await later(3_000);
    expect(sent).toHaveLength(2);
  });
});
