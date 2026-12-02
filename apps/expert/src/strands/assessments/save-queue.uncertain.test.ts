import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveQueue, type Progress, type SaveReply, type SaveRequest } from './save-queue';

type A = { type: 'choices'; optionIds: string[] };
const ans = (value: string | null): A | null =>
  value === null ? null : { type: 'choices', optionIds: [value] };

type Sent = {
  request: SaveRequest<A>;
  signal: AbortSignal;
  resolve: (reply: SaveReply<A, Progress<A>>) => void;
  reject: (error: unknown) => void;
};

function setup(
  initial: Record<string, string | null> = {},
  revision = 1,
  extra: Record<string, unknown> = {},
) {
  const sent: Sent[] = [];
  let counter = 0;
  const answers: Record<string, A> = {};
  for (const [id, value] of Object.entries(initial)) {
    const answer = ans(value);
    if (answer) answers[id] = answer;
  }
  const queue = new SaveQueue<A>({
    initial: { revision, savedAt: null, answers },
    send: (request, signal) =>
      new Promise((resolve, reject) => {
        sent.push({ request, signal, resolve, reject });
      }),
    newId: () => `save-${++counter}`,
    isFinal: (error) => error === 'final',
    ...extra,
  });
  return { queue, sent };
}

const reply = (
  outcome: SaveReply<A, Progress<A>>['outcome'],
  revision: number,
  values: Record<string, string | null>,
): SaveReply<A, Progress<A>> => {
  const answers: Record<string, A> = {};
  for (const [id, value] of Object.entries(values)) {
    const answer = ans(value);
    if (answer) answers[id] = answer;
  }
  return { outcome, attempt: { revision, savedAt: '2026-12-01T10:42:00.000Z', answers } };
};
const tick = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('an answer cleared while its save is still uncertain', () => {
  const notSaved = (queue: SaveQueue<A>) => {
    const snap = queue.getSnapshot();
    expect(snap.status['q1']).toBeDefined();
    expect(snap.status['q1']).not.toBe('saved');
    expect(snap.dirty).toBe(true);
  };

  it('is not shown as saved while the save is running', () => {
    const { queue } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    // Back to blank: the draft and the saved answers are both blank, but the server may hold A.
    queue.edit('q1', null);
    notSaved(queue);
  });

  it('is not shown as saved after the reply is lost', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    queue.edit('q1', null);
    sent[0]?.reject(new Error('offline'));
    await tick();
    notSaved(queue);
  });

  it('is not shown as saved after it gives up retrying', async () => {
    const { queue, sent } = setup({}, 1, { maxRetries: 1, backoffMs: [100] });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    queue.edit('q1', null);
    sent[0]?.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(100);
    sent[1]?.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(queue.getSnapshot().gaveUp).toBe(true);
    notSaved(queue);
  });

  it('is saved once the server confirms, and the blank goes out after it', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    queue.edit('q1', null);
    sent[0]?.resolve(reply('saved', 2, { q1: 'a' }));
    await vi.advanceTimersByTimeAsync(800);
    expect(sent[1]?.request.changes).toEqual({ q1: null });
    sent[1]?.resolve(reply('saved', 3, {}));
    await tick();
    // A blank answer has no status at all: nothing is left unsaved.
    expect(queue.getSnapshot().status['q1'] ?? 'saved').toBe('saved');
    expect(queue.getSnapshot().dirty).toBe(false);
  });
});

describe('a request whose result was unknown is never dropped by a final error', () => {
  /** A is saved. B is sent and its reply is lost. The expert goes back to A. A final error follows. */
  async function lostThenFinal(how: 'lost' | 'timeout') {
    const made = setup({ q1: 'a' });
    const { queue, sent } = made;
    queue.edit('q1', ans('b'));
    queue.saveSoon();
    if (how === 'lost') sent[0]?.reject(new Error('offline'));
    else await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(1_000);
    queue.edit('q1', ans('a'));
    await vi.advanceTimersByTimeAsync(0);
    sent[1]?.reject('final');
    await tick();
    return made;
  }

  it.each(['lost', 'timeout'] as const)(
    'keeps the same request for Try saving again after a %s send, and does not say saved',
    async (how) => {
      const { queue, sent } = await lostThenFinal(how);
      const snap = queue.getSnapshot();
      expect(snap.failure).toBe('final');
      expect(snap.retrying).toBe(false);
      expect(snap.status['q1']).not.toBe('saved');
      expect(snap.dirty).toBe(true);
      queue.retryNow();
      expect(sent).toHaveLength(3);
      expect(sent[2]?.request).toEqual(sent[0]?.request);
      expect(sent[2]?.request.changes).toEqual({ q1: ans('b') });
      expect(queue.getSnapshot().saving).toBe(true);
      expect(queue.getSnapshot().failure).toBeNull();
      expect(queue.getSnapshot().retrying).toBe(false);
      // The server did take B. Then the later A goes out after it.
      sent[2]?.resolve(reply('saved', 2, { q1: 'b' }));
      await vi.advanceTimersByTimeAsync(800);
      expect(sent[3]?.request.changes).toEqual({ q1: ans('a') });
      expect(sent[3]?.request.baseRevision).toBe(2);
    },
  );

  it('does not treat a fresh copy from the server as proof that it cannot still finish', async () => {
    const { queue, sent } = await lostThenFinal('lost');
    queue.adoptServer(reply('saved', 5, { q1: 'a' }).attempt);
    expect(queue.getSnapshot().dirty).toBe(true);
    queue.retryNow();
    expect(sent[2]?.request).toEqual(sent[0]?.request);
  });

  it('still drops a request whose every result was known', async () => {
    const { queue, sent } = setup({ q1: 'a' });
    queue.edit('q1', ans('b'));
    queue.saveSoon();
    // The server answered, with a clear refusal. Nothing about it is unknown.
    sent[0]?.reject('final');
    await tick();
    queue.edit('q1', ans('a'));
    expect(queue.getSnapshot().failure).toBe('final');
    queue.retryNow();
    expect(sent).toHaveLength(1);
    expect(queue.getSnapshot().status['q1']).toBe('saved');
    expect(queue.getSnapshot().dirty).toBe(false);
  });

  // After a wipe nothing is unsaved. After a stop this only checks that the queue stopped: it does
  // not check what a stop does with the held request.
  it('is still cleared by a wipe, and a stop stops it', async () => {
    const wiped = await lostThenFinal('lost');
    wiped.queue.wipe();
    expect(wiped.queue.getSnapshot().dirty).toBe(false);
    const stopped = await lostThenFinal('lost');
    stopped.queue.stop();
    expect(stopped.queue.getSnapshot().stopped).toBe(true);
  });

  it('is settled by an accepted reply, under the usual closed rule', async () => {
    const { queue, sent } = await lostThenFinal('lost');
    queue.retryNow();
    sent[2]?.resolve(reply('closed', 4, { q1: 'a' }));
    await tick();
    expect(queue.getSnapshot().closed?.outcome).toBe('closed');
  });
});

describe('an old retry cannot overwrite another tab', () => {
  /**
   * A is saved at revision 1. This tab sends B and loses the reply. The other tab saw B and saved
   * A. The retry gets `stale`.
   */
  async function lostThenStale(revision: number, server: Record<string, string | null>) {
    const made = setup({ q1: 'a', q2: 'x' }, 1);
    const { queue, sent } = made;
    queue.edit('q1', ans('b'));
    queue.edit('q2', ans('y'));
    queue.saveSoon();
    sent[0]?.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(1_000);
    return { ...made, stale: () => sent[1]?.resolve(reply('stale', revision, server)) };
  }

  it('shows a conflict, and sends nothing, when two or more saves went in', async () => {
    const { queue, sent, stale } = await lostThenStale(3, { q1: 'a', q2: 'y' });
    stale();
    await vi.advanceTimersByTimeAsync(5_000);
    const snap = queue.getSnapshot();
    expect(snap.conflicts).toEqual([{ id: 'q1', mine: ans('b'), saved: ans('a') }]);
    // q2 agrees with the server, so there is nothing to ask and nothing to send for it.
    expect(sent).toHaveLength(2);
    expect(snap.answers['q1']).toEqual(ans('b'));
  });

  it('keeps the current rules when only one other save went in', async () => {
    const { queue, sent, stale } = await lostThenStale(2, { q1: 'a', q2: 'x' });
    stale();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getSnapshot().conflicts).toEqual([]);
    // Our save did not go through, so it goes out again from the new revision.
    expect(sent[2]?.request.baseRevision).toBe(2);
    expect(sent[2]?.request.changes).toEqual({ q1: ans('b'), q2: ans('y') });
  });

  it('makes no conflict where the values match', async () => {
    const { queue, sent, stale } = await lostThenStale(3, { q1: 'b', q2: 'y' });
    stale();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(queue.getSnapshot().conflicts).toEqual([]);
    expect(queue.getSnapshot().dirty).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it('compares with what the expert has now, not what was sent', async () => {
    const { queue, sent, stale } = await lostThenStale(3, { q1: 'a', q2: 'y' });
    queue.edit('q1', ans('c'));
    stale();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(queue.getSnapshot().conflicts).toEqual([{ id: 'q1', mine: ans('c'), saved: ans('a') }]);
    expect(sent).toHaveLength(2);
    // Going back to the server's value ends the conflict, and there is nothing to send.
    queue.edit('q1', ans('a'));
    expect(queue.getSnapshot().conflicts).toEqual([]);
  });

  it('keeps a separate conflict for each answer that differs', async () => {
    const { queue, stale } = await lostThenStale(4, { q1: 'a', q2: 'x' });
    stale();
    await vi.advanceTimersByTimeAsync(0);
    expect(
      queue
        .getSnapshot()
        .conflicts.map((conflict) => conflict.id)
        .sort(),
    ).toEqual(['q1', 'q2']);
  });

  it('keeps the current rules when every result was known', async () => {
    const { queue, sent } = setup({ q1: 'a' }, 1);
    queue.edit('q1', ans('b'));
    queue.saveSoon();
    sent[0]?.resolve(reply('stale', 3, { q1: 'a' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getSnapshot().conflicts).toEqual([]);
    expect(sent[1]?.request.changes).toEqual({ q1: ans('b') });
  });
});

describe('what a wipe reports', () => {
  // The second wipe reports false whether or not the queue checks that it was already wiped,
  // because a wiped queue has nothing left that is unsaved. So this does not isolate that check.
  it('reports unsaved answers only the first time it wipes', () => {
    const onWipe = vi.fn();
    const { queue } = setup({}, 1, { onWipe });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    queue.wipe();
    queue.wipe();
    expect(onWipe.mock.calls).toEqual([[true], [false]]);
  });

  it('does not report the unconfirmed answers of a closed queue when it is wiped', async () => {
    const onWipe = vi.fn();
    const { queue, sent } = setup({}, 1, { onWipe });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    sent[0]?.resolve(reply('closed', 2, {}));
    await tick();
    expect(queue.getSnapshot().closed).not.toBeNull();
    // The closing reply does not confirm the answer, so it still counts as unconfirmed.
    expect(queue.getSnapshot().dirty).toBe(true);
    queue.wipe();
    expect(onWipe.mock.calls).toEqual([[false]]);
  });
});
