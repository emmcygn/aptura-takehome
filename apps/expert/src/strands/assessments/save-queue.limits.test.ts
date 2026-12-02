/*
 * Round 13, queue only: P1 (one `online` try is at most one save and one immediate follow-up),
 * P2 (moving between questions never restarts saving that has stopped), P10 (urgent mode that is
 * already on is not started again) and P11 (conflict choices do nothing on a closed or stopped
 * queue). Every mock stops after a fixed number of calls and every run has a fixed number of steps,
 * so a broken rule shows up as a big count, not as a run that never ends.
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
  const calls = { edits: 0 };
  const queue = new SaveQueue<A>({
    initial: { revision: 1, savedAt: null, answers: {} },
    send: (request) =>
      new Promise((resolve, reject) => {
        // A hard stop: past this the mock never answers and records nothing.
        if (sent.length >= 300) return;
        sent.push({ at: Date.now(), request, resolve, reject });
      }),
    newId: () => `save-${++counter}`,
    isFinal: (error) => error === 'final',
    waitsForSession: (error) => error === 'session',
    onEdit: () => (calls.edits += 1),
    ...options,
  });
  return { queue, sent, calls };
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

type Cause = 'retries' | 'session' | 'nothing';
const causes: Cause[] = ['retries', 'session', 'nothing'];

/** Saving stops for one of the three reasons. The fixed steps and the mock cap keep it bounded. */
async function stopped(cause: Cause, extra: Record<string, unknown> = {}) {
  const made = setup({ maxRetries: 1, ...extra });
  const { queue, sent } = made;
  queue.edit('q1', ans('a'));
  queue.saveSoon();
  await settle();
  let answered = 0;
  const steps = cause === 'session' ? 130 : 40;
  for (let step = 0; step < steps; step += 1) {
    while (answered < sent.length && answered < 250) {
      const item = sent[answered]!;
      answered += 1;
      if (cause === 'nothing') item.resolve(reply('saved', 1 + answered, { q1: 'other' }));
      else item.reject(cause === 'session' ? 'session' : 'lost');
      await settle();
    }
    await later(cause === 'session' ? 5_000 : 60_000);
  }
  expect(queue.getSnapshot().gaveUp).toBe(true);
  return made;
}

describe('P1: one online event, at most one save and one immediate follow-up', () => {
  // The first result of the online save, and what the follow-up gets.
  const second: Array<[string, (item: Sent) => void]> = [
    ['settles nothing again', (item) => item.resolve(reply('saved', 700, { q1: 'other' }))],
    ['is lost', (item) => item.reject('lost')],
    ['gets a session failure', (item) => item.reject('session')],
  ];

  // The follow-up count was already used up by the replies that settled nothing, so today's rules
  // allow no immediate follow-up here: the online save is the only one.
  it('saving stopped because of replies that settled nothing: exactly 1 send, whatever comes back', async () => {
    const { queue, sent } = await stopped('nothing');
    const base = sent.length;
    queue.reconnected();
    await settle();
    sent[base]!.resolve(reply('saved', 600, { q1: 'other' }));
    await settle();
    for (let step = 0; step < 10; step += 1) await later(60_000);
    expect(sent).toHaveLength(base + 1);
    expect(queue.getSnapshot().gaveUp).toBe(true);
  });

  describe.each(['retries', 'session'] as const)('saving stopped because of %s', (cause) => {
    it.each(second)(
      'the online save settles nothing, the follow-up %s: exactly 2 sends',
      async (_n, answer) => {
        const { queue, sent } = await stopped(cause);
        const base = sent.length;
        queue.reconnected();
        await settle();
        expect(sent).toHaveLength(base + 1);
        // The reply to the online save settles nothing.
        sent[base]!.resolve(reply('saved', 600, { q1: 'other' }));
        await settle();
        // The one immediate follow-up, and no gap.
        expect(sent).toHaveLength(base + 2);
        expect(sent[base + 1]!.at - sent[base]!.at).toBe(0);
        answer(sent[base + 1]!);
        await settle();
        // Ten minutes later: nothing more, with no retry, no session wait and no follow-up.
        for (let step = 0; step < 10; step += 1) await later(60_000);
        expect(sent).toHaveLength(base + 2);
        expect(queue.getSnapshot().gaveUp).toBe(true);
      },
    );

    it('the follow-up timing out ends it too: exactly 2 sends', async () => {
      const { queue, sent } = await stopped(cause);
      const base = sent.length;
      queue.reconnected();
      await settle();
      sent[base]!.resolve(reply('saved', 600, { q1: 'other' }));
      await settle();
      expect(sent).toHaveLength(base + 2);
      // No answer at all: it gives up waiting after the normal timeout, and stops.
      await later(15_000);
      for (let step = 0; step < 10; step += 1) await later(60_000);
      expect(sent).toHaveLength(base + 2);
    });

    it('the online save lost: exactly 1 send', async () => {
      const { queue, sent } = await stopped(cause);
      const base = sent.length;
      queue.reconnected();
      await settle();
      sent[base]!.reject('lost');
      await settle();
      for (let step = 0; step < 10; step += 1) await later(60_000);
      expect(sent).toHaveLength(base + 1);
    });

    it('the online save settles everything: it clears normally', async () => {
      const { queue, sent } = await stopped(cause);
      const base = sent.length;
      queue.reconnected();
      await settle();
      sent[base]!.resolve(reply('saved', 600, { q1: 'a' }));
      await settle();
      expect(queue.getSnapshot().dirty).toBe(false);
      expect(queue.getSnapshot().gaveUp).toBe(false);
      expect(sent).toHaveLength(base + 1);
    });

    // The person's own actions keep their normal rules during either send.
    const actions: Array<[string, (queue: SaveQueue<A>) => void]> = [
      ['an accepted edit', (queue) => void queue.edit('q1', ans('b'))],
      ['Try again', (queue) => queue.retryNow()],
      ['Review (flush)', (queue) => void queue.flush()],
    ];
    it.each(actions)(
      '%s during the follow-up: its result goes back to the normal rules',
      async (_n, act) => {
        const { queue, sent } = await stopped(cause, { backoffMs: [3_000] });
        const base = sent.length;
        queue.reconnected();
        await settle();
        sent[base]!.resolve(reply('saved', 600, { q1: 'other' }));
        await settle();
        expect(sent).toHaveLength(base + 2);
        act(queue);
        await settle();
        expect(sent).toHaveLength(base + 2);
        sent[base + 1]!.reject('lost');
        await settle();
        // The normal rules: a retry comes after the normal wait (session waits wait five seconds).
        await later(5_000);
        expect(sent.length).toBeGreaterThan(base + 2);
        expect(sent.length).toBeLessThanOrEqual(base + 12);
      },
    );
  });
});

describe('P2: moving between questions never restarts saving that has stopped', () => {
  it.each(causes)(
    'saving stopped because of %s: 20 moves send nothing, an edit does',
    async (cause) => {
      const { queue, sent } = await stopped(cause);
      const base = sent.length;
      for (let i = 0; i < 20; i += 1) {
        queue.saveSoon();
        await settle();
      }
      for (let step = 0; step < 10; step += 1) await later(60_000);
      expect(sent).toHaveLength(base);
      // A real edit still saves.
      queue.edit('q1', ans('b'));
      queue.saveSoon();
      await settle();
      expect(sent).toHaveLength(base + 1);
    },
  );
});

describe('P10: urgent mode that is already on is not started again', () => {
  it('a retry waits exactly 500 ms, however often urgent mode is turned on', async () => {
    const { queue, sent } = setup();
    queue.setUrgent(true);
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    sent[0]!.reject('lost');
    await settle();
    await later(249);
    queue.setUrgent(true);
    await later(250);
    queue.setUrgent(true);
    // 499 ms after the loss: nothing yet.
    expect(sent).toHaveLength(1);
    await later(1);
    // Exactly 500 ms: the retry.
    expect(sent).toHaveLength(2);
    expect(sent[1]!.at - sent[0]!.at).toBe(500);
  });

  it('a running save times out at exactly 1,500 ms, however often urgent mode is turned on', async () => {
    const { queue, sent } = setup();
    queue.setUrgent(true);
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    await later(700);
    queue.setUrgent(true);
    await later(799);
    // 1,499 ms: still waiting for the reply.
    expect(queue.getSnapshot().saving).toBe(true);
    expect(sent).toHaveLength(1);
    await later(1);
    // 1,500 ms: given up on, and the retry wait (500 ms) has started.
    expect(queue.getSnapshot().saving).toBe(false);
    await later(500);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.at - sent[0]!.at).toBe(2_000);
  });

  it('turning urgent mode on after it was off still shortens a wait that is running', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await settle();
    sent[0]!.reject('lost');
    await settle();
    await later(100);
    queue.setUrgent(true);
    await later(499);
    expect(sent).toHaveLength(1);
    await later(1);
    expect(sent).toHaveLength(2);
  });
});

describe('P11: conflict choices do nothing on a closed or stopped queue', () => {
  async function twoConflicts() {
    const made = setup();
    const { queue, sent } = made;
    queue.edit('q1', ans('a'));
    queue.edit('q2', ans('a'));
    queue.saveSoon();
    await settle();
    sent[0]!.resolve(reply('stale', 3, { q1: 'z', q2: 'y' }));
    await settle();
    expect(queue.getSnapshot().conflicts).toHaveLength(2);
    return made;
  }

  it('a closed queue ignores both choices: no change, no callback, no send', async () => {
    const { queue, sent, calls } = await twoConflicts();
    // A new answer's save comes back closed.
    queue.edit('q3', ans('a'));
    queue.saveSoon();
    await settle();
    sent[sent.length - 1]!.resolve(reply('closed', 4, { q1: 'z', q2: 'y' }));
    await settle();
    expect(queue.getSnapshot().closed).not.toBeNull();
    const before = calls.edits;
    const total = sent.length;
    const answers = JSON.stringify(queue.getSnapshot().answers);
    queue.useSaved('q1');
    queue.keepMine('q2');
    await later(5_000);
    expect(calls.edits).toBe(before);
    expect(sent).toHaveLength(total);
    expect(JSON.stringify(queue.getSnapshot().answers)).toBe(answers);
    expect(queue.getSnapshot().conflicts).toHaveLength(2);
  });

  it('a stopped queue ignores both choices too', async () => {
    const { queue, sent, calls } = await twoConflicts();
    queue.stop();
    const before = calls.edits;
    const total = sent.length;
    const answers = JSON.stringify(queue.getSnapshot().answers);
    queue.useSaved('q1');
    queue.keepMine('q2');
    await later(5_000);
    expect(calls.edits).toBe(before);
    expect(sent).toHaveLength(total);
    expect(JSON.stringify(queue.getSnapshot().answers)).toBe(answers);
    expect(queue.getSnapshot().conflicts).toHaveLength(2);
  });

  it('an open queue still takes both choices', async () => {
    const { queue, calls } = await twoConflicts();
    queue.useSaved('q1');
    expect(calls.edits).toBeGreaterThan(0);
    queue.keepMine('q2');
    expect(queue.getSnapshot().conflicts).toHaveLength(0);
  });
});
