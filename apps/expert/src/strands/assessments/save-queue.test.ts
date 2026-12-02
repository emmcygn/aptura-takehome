import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveQueue, type Progress, type SaveReply, type SaveRequest } from './save-queue';

type A = { type: 'choices'; optionIds: string[] };
const pick = (...ids: string[]): A => ({ type: 'choices', optionIds: ids });

type Pending = {
  request: SaveRequest<A>;
  resolve: (reply: SaveReply<A, Progress<A>>) => void;
  reject: (error: unknown) => void;
};

function setup(initial: Progress<A> = { revision: 0, savedAt: null, answers: {} }) {
  const sent: Pending[] = [];
  let counter = 0;
  const queue = new SaveQueue<A>({
    initial,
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
  answers: Record<string, A>,
) => ({ outcome, attempt: { revision, savedAt: '2026-12-01T10:42:00.000Z', answers } });

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('sending', () => {
  it('waits 800 ms after the last change and sends one save', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', pick('a'));
    await vi.advanceTimersByTimeAsync(500);
    queue.edit('q1', pick('b'));
    await vi.advanceTimersByTimeAsync(799);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.map((s) => s.request)).toEqual([
      { saveId: 'save-1', baseRevision: 0, changes: { q1: pick('b') } },
    ]);
  });

  it('sends straight away when asked', () => {
    const { queue, sent } = setup();
    queue.edit('q1', pick('a'));
    queue.saveSoon();
    expect(sent).toHaveLength(1);
  });

  it('keeps edits made during a save for the next one, and never says Saved early', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', pick('a'));
    queue.saveSoon();
    queue.edit('q1', pick('b'));
    queue.edit('q2', pick('c'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent).toHaveLength(1);
    expect(queue.getSnapshot().status['q1']).toBe('unsaved');
    sent[0]?.resolve(reply('saved', 1, { q1: pick('a') }));
    await settle();
    // The reply holds "a", but the page now shows "b": it is only being saved, not saved.
    expect(queue.getSnapshot().status['q1']).toBe('saving');
    expect(queue.getSnapshot().dirty).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.request).toEqual({
      saveId: 'save-2',
      baseRevision: 1,
      changes: { q1: pick('b'), q2: pick('c') },
    });
    sent[1]?.resolve(reply('saved', 2, { q1: pick('b'), q2: pick('c') }));
    await settle();
    const snap = queue.getSnapshot();
    expect(snap.status).toEqual({ q1: 'saved', q2: 'saved' });
    expect(snap.dirty).toBe(false);
    expect(snap.revision).toBe(2);
  });

  it('resends the same save before newer edits after a lost reply, with backing off', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', pick('a'));
    queue.saveSoon();
    queue.edit('q2', pick('c'));
    sent[0]?.reject(new Error('offline'));
    await settle();
    expect(queue.getSnapshot().retrying).toBe(true);
    // The reply was lost, so the server may already hold it: "maybe", not "saving" (N8).
    expect(queue.getSnapshot().status['q1']).toBe('maybe');
    await vi.advanceTimersByTimeAsync(999);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.request).toEqual(sent[0]?.request);
    sent[1]?.reject(new Error('offline'));
    await settle();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(3);
    sent[2]?.resolve(reply('saved', 1, { q1: pick('a') }));
    await settle();
    expect(sent[3]?.request).toEqual({
      saveId: 'save-2',
      baseRevision: 1,
      changes: { q2: pick('c') },
    });
  });

  it('tries again at once when the browser comes back online', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', pick('a'));
    queue.saveSoon();
    sent[0]?.reject(new Error('offline'));
    await settle();
    queue.retryNow();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.request.saveId).toBe(sent[0]?.request.saveId);
  });

  it('stops for good on an error that retrying cannot fix', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', pick('a'));
    const flushed = queue.flush();
    sent[0]?.reject('final');
    await expect(flushed).resolves.toEqual({ ok: false, reason: 'failed' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
    expect(queue.getSnapshot().failure).toBe('final');
  });
});

describe('flush', () => {
  it('resolves when everything is saved', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', pick('a'));
    const flushed = queue.flush();
    expect(sent).toHaveLength(1);
    sent[0]?.resolve(reply('saved', 1, { q1: pick('a') }));
    await expect(flushed).resolves.toEqual({ ok: true });
  });

  it('is ready at once when nothing changed', async () => {
    const { queue } = setup();
    await expect(queue.flush()).resolves.toEqual({ ok: true });
  });

  it('says offline when the save gets no reply, and keeps trying', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', pick('a'));
    const flushed = queue.flush();
    sent[0]?.reject(new Error('offline'));
    await expect(flushed).resolves.toEqual({ ok: false, reason: 'offline' });
    expect(queue.getSnapshot().dirty).toBe(true);
  });
});

describe('another tab saved first', () => {
  const start = { revision: 1, savedAt: null, answers: { q1: pick('a') } };

  it('keeps unsaved answers, shows real conflicts only, and leaves other questions alone', async () => {
    const { queue, sent } = setup(start);
    queue.edit('q1', pick('b'));
    queue.edit('q2', pick('c'));
    queue.saveSoon();
    // Another tab changed q1 to "d" and saved at revision 2.
    sent[0]?.resolve(reply('stale', 2, { q1: pick('d') }));
    await settle();
    const snap = queue.getSnapshot();
    expect(snap.conflicts).toEqual([{ id: 'q1', mine: pick('b'), saved: pick('d') }]);
    expect(snap.answers['q1']).toEqual(pick('b'));
    expect(snap.revision).toBe(2);
    // The other question goes out again from the new revision, without the conflict.
    expect(sent[1]?.request).toEqual({
      saveId: 'save-2',
      baseRevision: 2,
      changes: { q2: pick('c') },
    });
  });

  it('Keep mine sends a new save from the latest revision', async () => {
    const { queue, sent } = setup(start);
    queue.edit('q1', pick('b'));
    queue.saveSoon();
    sent[0]?.resolve(reply('stale', 2, { q1: pick('d') }));
    await settle();
    expect(sent).toHaveLength(1);
    queue.keepMine('q1');
    expect(sent[1]?.request).toEqual({
      saveId: 'save-2',
      baseRevision: 2,
      changes: { q1: pick('b') },
    });
    expect(queue.getSnapshot().conflicts).toEqual([]);
  });

  it('Use saved takes the other version and sends nothing', async () => {
    const { queue, sent } = setup(start);
    queue.edit('q1', pick('b'));
    queue.saveSoon();
    sent[0]?.resolve(reply('stale', 2, { q1: pick('d') }));
    await settle();
    queue.useSaved('q1');
    const snap = queue.getSnapshot();
    expect(snap.answers['q1']).toEqual(pick('d'));
    expect(snap.status['q1']).toBe('saved');
    expect(sent).toHaveLength(1);
  });

  it('is not a conflict when the other tab changed a different question', async () => {
    const { queue, sent } = setup(start);
    queue.edit('q1', pick('b'));
    queue.saveSoon();
    sent[0]?.resolve(reply('stale', 2, { q1: pick('a'), q2: pick('e') }));
    await settle();
    const snap = queue.getSnapshot();
    expect(snap.conflicts).toEqual([]);
    expect(snap.answers['q2']).toEqual(pick('e'));
    expect(sent[1]?.request.changes).toEqual({ q1: pick('b') });
  });

  it('is not a conflict when both tabs chose the same answer', async () => {
    const { queue, sent } = setup(start);
    queue.edit('q1', pick('b'));
    queue.saveSoon();
    sent[0]?.resolve(reply('stale', 2, { q1: pick('b') }));
    await settle();
    expect(queue.getSnapshot().conflicts).toEqual([]);
    expect(queue.getSnapshot().dirty).toBe(false);
  });
});

describe('the attempt ended', () => {
  it.each(['closed', 'access_ended'] as const)('stops saving on %s', async (outcome) => {
    const { queue, sent } = setup();
    queue.edit('q1', pick('a'));
    const flushed = queue.flush();
    sent[0]?.resolve(reply(outcome, 4, { q2: pick('c') }));
    await expect(flushed).resolves.toEqual({ ok: false, reason: 'closed' });
    const snap = queue.getSnapshot();
    expect(snap.closed?.outcome).toBe(outcome);
    expect(snap.closed?.attempt.answers).toEqual({ q2: pick('c') });
    expect(queue.edit('q1', pick('b'))).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(1);
  });

  it('refuses edits once locked, but still finishes what was already typed', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', pick('a'));
    queue.lock();
    expect(queue.edit('q2', pick('c'))).toBe(false);
    const flushed = queue.flush();
    expect(sent[0]?.request.changes).toEqual({ q1: pick('a') });
    sent[0]?.resolve(reply('saved', 1, { q1: pick('a') }));
    await expect(flushed).resolves.toEqual({ ok: true });
    // Extra time arrived after the old time ran out.
    queue.unlock();
    expect(queue.edit('q2', pick('c'))).toBe(true);
  });
});
