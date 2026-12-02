/*
 * Saves must never repeat without a delay or a limit. Each test below gives the queue a server
 * that never settles the save, and counts what is sent. The caps are fixed numbers: a save may
 * come straight back once (for example after a real stale reply), then waits grow, then it stops
 * and only the person can send it again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveQueue, type Progress, type SaveReply, type SaveRequest } from './save-queue';

type A = { type: 'choices'; optionIds: string[] };
const ans = (value: string): A => ({ type: 'choices', optionIds: [value] });

type Sent = {
  request: SaveRequest<A>;
  resolve: (reply: SaveReply<A, Progress<A>>) => void;
  reject: (error: unknown) => void;
};
type Respond = (request: SaveRequest<A>, n: number) => SaveReply<A, Progress<A>> | Error;

function setup() {
  const sent: Sent[] = [];
  let counter = 0;
  const queue = new SaveQueue<A>({
    initial: { revision: 1, savedAt: null, answers: {} },
    send: (request) =>
      new Promise((resolve, reject) => {
        sent.push({ request, resolve, reject });
      }),
    newId: () => `save-${++counter}`,
    isFinal: (error) => error === 'final',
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

/** Answers every send the moment it goes out, and lets `seconds` of fake time pass. */
async function drive(sent: Sent[], respond: Respond, seconds: number) {
  let handled = 0;
  const drain = async () => {
    // A hard stop so a bug shows up as a big count, not a frozen test.
    while (handled < sent.length && handled < 500) {
      const item = sent[handled];
      const n = handled;
      handled += 1;
      if (!item) break;
      const result = respond(item.request, n);
      if (result instanceof Error) item.reject(result.message);
      else item.resolve(result);
      await vi.advanceTimersByTimeAsync(0);
    }
  };
  await drain();
  for (let s = 0; s < seconds; s += 1) {
    await vi.advanceTimersByTimeAsync(1_000);
    await drain();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const TEN_MINUTES = 600;
/* One send, one quick send again, then at most this many more over ten minutes. */
const MOST_SENDS = 8;

describe('a server that never settles the save', () => {
  it('different-form replies: saved, but with a different answer each time', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await drive(
      sent,
      (request, n) => reply('saved', request.baseRevision + 1, { q1: `other-${n}` }),
      TEN_MINUTES,
    );
    expect(sent.length).toBeLessThanOrEqual(MOST_SENDS);
    expect(queue.getSnapshot().gaveUp).toBe(true);
  });

  it('never-matching replies: saved, but the server keeps the answer out', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await drive(sent, (request) => reply('saved', request.baseRevision + 1, {}), TEN_MINUTES);
    expect(sent.length).toBeLessThanOrEqual(MOST_SENDS);
    expect(queue.getSnapshot().gaveUp).toBe(true);
  });

  it('repeated stale replies that carry the same answers', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await drive(sent, (request) => reply('stale', request.baseRevision + 1, {}), TEN_MINUTES);
    expect(sent.length).toBeLessThanOrEqual(MOST_SENDS);
    expect(queue.getSnapshot().gaveUp).toBe(true);
  });

  it('stale replies that are answered without any time passing stop quickly', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await drive(sent, (request) => reply('stale', request.baseRevision + 1, {}), 0);
    // No time passed: only the first send and one quick send again may have gone out.
    expect(sent.length).toBeLessThanOrEqual(2);
  });

  it('stale replies mixed with lost replies', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await drive(
      sent,
      (request, n) =>
        n % 2 === 0 ? reply('stale', request.baseRevision + 1, {}) : new Error('Network'),
      TEN_MINUTES,
    );
    expect(sent.length).toBeLessThanOrEqual(MOST_SENDS * 2);
    expect(queue.getSnapshot().gaveUp).toBe(true);
  });

  it('waits and stops after a stuck save, and only the person can send it again', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    const stuck: Respond = (request) => reply('saved', request.baseRevision + 1, {});
    await drive(sent, stuck, TEN_MINUTES);
    const stopped = sent.length;
    await drive(sent, stuck, TEN_MINUTES);
    expect(sent.length).toBe(stopped);
    // Try again: one more round goes out, and it can stop again.
    queue.retryNow();
    await drive(sent, stuck, TEN_MINUTES);
    expect(sent.length).toBeGreaterThan(stopped);
    expect(sent.length).toBeLessThanOrEqual(stopped + MOST_SENDS);
  });

  it('a new edit after it stopped is sent, and a server that settles it ends the trouble', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await drive(sent, (request) => reply('saved', request.baseRevision + 1, {}), TEN_MINUTES);
    expect(queue.getSnapshot().gaveUp).toBe(true);
    const before = sent.length;
    queue.edit('q1', ans('b'));
    await drive(sent, (request) => reply('saved', request.baseRevision + 1, { q1: 'b' }), 5);
    expect(sent.length).toBeGreaterThan(before);
    expect(queue.getSnapshot().gaveUp).toBe(false);
    expect(queue.getSnapshot().dirty).toBe(false);
  });

  it('a polled copy of the page does not send a stuck save again', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await drive(sent, (request) => reply('saved', request.baseRevision + 1, {}), TEN_MINUTES);
    const stopped = sent.length;
    for (let revision = 100; revision < 110; revision += 1) {
      queue.adoptServer({ revision, savedAt: null, answers: {} });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(sent.length).toBe(stopped);
  });
});

describe('a real stale reply still works', () => {
  it('sends the save again at once, from the new revision, and settles', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await drive(
      sent,
      (request, n) =>
        n === 0
          ? reply('stale', 2, { q2: 'z' })
          : reply('saved', request.baseRevision + 1, { q1: 'a', q2: 'z' }),
      0,
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]?.request.baseRevision).toBe(2);
    expect(queue.getSnapshot().dirty).toBe(false);
    expect(queue.getSnapshot().gaveUp).toBe(false);
  });

  it('edits made while a save is out go next, one after another, with no limit hit', async () => {
    const { queue, sent } = setup();
    let revision = 1;
    queue.edit('q1', ans('0'));
    queue.saveSoon();
    for (let i = 1; i <= 20; i += 1) {
      const item = sent[i - 1];
      if (!item) throw new Error('missing send');
      queue.edit('q1', ans(String(i)));
      revision += 1;
      item.resolve(reply('saved', revision, { q1: String(i - 1) }));
      // The pause after an edit passes, and the next save goes out.
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(sent.length).toBeGreaterThanOrEqual(20);
    expect(queue.getSnapshot().gaveUp).toBe(false);
  });
});
