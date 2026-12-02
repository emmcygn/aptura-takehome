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

function setup(initial: Record<string, string | null> = {}, extra: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  let counter = 0;
  const answers: Record<string, A> = {};
  for (const [id, value] of Object.entries(initial)) {
    const answer = ans(value);
    if (answer) answers[id] = answer;
  }
  const queue = new SaveQueue<A>({
    initial: { revision: 1, savedAt: null, answers },
    send: (request, signal) =>
      new Promise((resolve, reject) => {
        sent.push({ request, signal, resolve, reject });
      }),
    newId: () => `save-${++counter}`,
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

describe('an answer that is still being saved is never shown as Saved', () => {
  it('stays unsaved and dirty when the expert goes back to the saved value', async () => {
    const { queue, sent } = setup({ q1: 'x' });
    queue.edit('q1', ans('y'));
    queue.saveSoon();
    queue.edit('q1', ans('x'));
    const snap = queue.getSnapshot();
    expect(snap.status['q1']).not.toBe('saved');
    expect(snap.dirty).toBe(true);
    // The server may hold "y". Once it confirms that, the later "x" goes out.
    sent[0]?.resolve(reply('saved', 2, { q1: 'y' }));
    await vi.advanceTimersByTimeAsync(800);
    expect(sent[1]?.request.changes).toEqual({ q1: ans('x') });
    expect(queue.getSnapshot().dirty).toBe(true);
    sent[1]?.resolve(reply('saved', 3, { q1: 'x' }));
    await tick();
    expect(queue.getSnapshot().status['q1']).toBe('saved');
    expect(queue.getSnapshot().dirty).toBe(false);
  });
});

describe('a stale reply never drops a later edit', () => {
  const values = [null, 'a', 'b', 'c'] as const;
  type Value = (typeof values)[number];
  type Row = { old: Value; sent: Value | 'not sent'; now: Value; server: Value };
  const rows: Row[] = [];
  for (const old of values)
    for (const sentValue of [...values, 'not sent'] as const)
      for (const now of values)
        for (const server of values) {
          if (sentValue !== 'not sent' && sentValue === old) continue;
          rows.push({ old, sent: sentValue, now, server });
        }

  it.each(rows)('old=$old sent=$sent now=$now server=$server', async (row) => {
    const { queue, sent } = setup({ q1: row.old, q2: null });
    if (row.sent === 'not sent') {
      // Another question is on its way. This one is edited after that.
      queue.edit('q2', ans('a'));
      queue.saveSoon();
      queue.edit('q1', ans(row.now));
    } else {
      queue.edit('q1', ans(row.sent));
      queue.saveSoon();
      queue.edit('q1', ans(row.now));
    }
    sent[0]?.resolve(reply('stale', 2, { q1: row.server }));
    await tick();
    const snap = queue.getSnapshot();
    const touched = row.sent !== 'not sent' || row.now !== row.old;
    const mine = ans(row.now);
    if (!touched) {
      expect(snap.answers['q1'] ?? null).toEqual(ans(row.server));
      expect(snap.conflicts).toEqual([]);
      return;
    }
    // A later edit is never replaced silently.
    expect(snap.answers['q1'] ?? null).toEqual(mine);
    const conflict = snap.conflicts.find((entry) => entry.id === 'q1');
    if (row.now === row.server || row.server === row.old) {
      expect(conflict).toBeUndefined();
    } else {
      expect(conflict).toEqual({ id: 'q1', mine, saved: ans(row.server) });
    }
    // Nothing that differs from the server is shown as saved.
    if (row.now !== row.server) expect(snap.status['q1']).not.toBe('saved');
  });
});

describe('a queue that no page is showing', () => {
  it('finishes its save, then sends the edits made meanwhile, with nobody watching', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    queue.edit('q2', ans('c'));
    sent[0]?.resolve(reply('saved', 2, { q1: 'a' }));
    await vi.advanceTimersByTimeAsync(800);
    expect(sent[1]?.request).toEqual({
      saveId: 'save-2',
      baseRevision: 2,
      changes: { q2: ans('c') },
    });
  });

  it('retries the same save after a lost reply, with nobody watching', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    sent[0]?.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent[1]?.request).toEqual(sent[0]?.request);
  });
});

describe('stopping and wiping', () => {
  it('stop ends every timer and the save that is out, and ignores a late reply', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    queue.edit('q2', ans('c'));
    queue.stop();
    expect(sent[0]?.signal.aborted).toBe(true);
    sent[0]?.resolve(reply('saved', 2, { q1: 'a', q2: 'c' }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
    expect(queue.getSnapshot().revision).toBe(1);
    expect(queue.getSnapshot().stopped).toBe(true);
  });

  it('wipe forgets every answer, and a late reply cannot bring them back', async () => {
    const wiped = vi.fn();
    const { queue, sent } = setup({ q1: 'x' }, { onWipe: wiped });
    queue.edit('q1', ans('y'));
    queue.saveSoon();
    queue.wipe();
    sent[0]?.resolve(reply('saved', 2, { q1: 'y' }));
    await tick();
    const snap = queue.getSnapshot();
    expect(snap.answers).toEqual({});
    expect(snap.dirty).toBe(false);
    expect(snap.stopped).toBe(true);
    expect(wiped).toHaveBeenCalledTimes(1);
    expect(queue.edit('q1', ans('z'))).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
  });

  it('wipes at once on an error that says the attempt is not theirs', async () => {
    const { queue, sent } = setup({}, { wipeOn: (error: unknown) => error === 'gone' });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    sent[0]?.reject('gone');
    await tick();
    expect(queue.getSnapshot().answers).toEqual({});
    expect(queue.getSnapshot().stopped).toBe(true);
  });
});

describe('a fresh copy from the server', () => {
  it('keeps unsaved edits, and never goes back to an older revision', async () => {
    const { queue } = setup({ q1: 'a' });
    queue.edit('q1', ans('b'));
    queue.adoptServer(reply('saved', 1, { q1: 'c' }).attempt);
    expect(queue.getSnapshot().revision).toBe(1);
    queue.adoptServer(reply('saved', 3, { q1: 'c', q2: 'a' }).attempt);
    const snap = queue.getSnapshot();
    expect(snap.revision).toBe(3);
    expect(snap.answers['q1']).toEqual(ans('b'));
    expect(snap.conflicts).toEqual([{ id: 'q1', mine: ans('b'), saved: ans('c') }]);
    expect(snap.answers['q2']).toEqual(ans('a'));
    queue.adoptServer(reply('saved', 2, { q1: 'a' }).attempt);
    expect(queue.getSnapshot().revision).toBe(3);
  });

  it('waits while a save is out, because its own reply says what the server holds', async () => {
    const { queue, sent } = setup({ q1: 'a' });
    queue.edit('q1', ans('b'));
    queue.saveSoon();
    queue.adoptServer(reply('saved', 5, { q1: 'c' }).attempt);
    expect(queue.getSnapshot().revision).toBe(1);
    expect(sent).toHaveLength(1);
  });
});

describe('limits', () => {
  it('refuses a further answer, and never drops one it holds', () => {
    const { queue } = setup({}, { maxAnswers: 2 });
    expect(queue.edit('q1', ans('a'))).toBe(true);
    expect(queue.edit('q2', ans('a'))).toBe(true);
    expect(queue.edit('q3', ans('a'))).toBe(false);
    const snap = queue.getSnapshot();
    expect(snap.refused).toBe('limit');
    expect(Object.keys(snap.answers)).toEqual(['q1', 'q2']);
    // Changing one it already holds is fine, and clears the message.
    expect(queue.edit('q1', ans('b'))).toBe(true);
    expect(queue.getSnapshot().refused).toBeNull();
  });

  it('stops retrying by itself after the limit, and sends the same save when asked', async () => {
    const { queue, sent } = setup({}, { maxRetries: 2, backoffMs: [100] });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    sent[0]?.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(100);
    sent[1]?.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(100);
    sent[2]?.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(3);
    expect(queue.getSnapshot().gaveUp).toBe(true);
    expect(queue.getSnapshot().dirty).toBe(true);
    queue.retryNow();
    expect(sent).toHaveLength(4);
    expect(sent[3]?.request).toEqual(sent[0]?.request);
    expect(queue.getSnapshot().gaveUp).toBe(false);
  });

  it('does not count waits for the session against the retry limit', async () => {
    const { queue, sent } = setup(
      {},
      { maxRetries: 2, waitsForSession: (error: unknown) => error === 'session' },
    );
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    for (let round = 0; round < 6; round += 1) {
      sent[round]?.reject('session');
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(sent.length).toBeGreaterThanOrEqual(6);
    expect(queue.getSnapshot().gaveUp).toBe(false);
    expect(new Set(sent.map((entry) => entry.request.saveId)).size).toBe(1);
  });
});

describe('timeouts, retry-after and the last seconds', () => {
  it('gives up on a save that hangs after 15 seconds and sends the same save again', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent[0]?.signal.aborted).toBe(true);
    expect(queue.getSnapshot().retrying).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.request).toEqual(sent[0]?.request);
    // A late reply to the abandoned try changes nothing.
    sent[0]?.resolve(reply('saved', 2, { q1: 'a' }));
    await tick();
    expect(queue.getSnapshot().saving).toBe(true);
  });

  it('waits as long as the server asks before trying again', async () => {
    const { queue, sent } = setup({}, { delayFor: () => 7_000 });
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    sent[0]?.reject(new Error('busy'));
    await vi.advanceTimersByTimeAsync(6_999);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(2);
  });

  it('uses short timeouts and quick retries for the last seconds, even for a hanging save', async () => {
    const { queue, sent } = setup();
    queue.edit('q1', ans('a'));
    queue.saveSoon();
    await vi.advanceTimersByTimeAsync(1_000);
    // Time ran out while that save was still hanging.
    queue.setUrgent(true);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sent[0]?.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.request.saveId).toBe(sent[0]?.request.saveId);
    sent[1]?.reject(new Error('offline'));
    await tick();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.request.saveId).toBe(sent[0]?.request.saveId);
  });
});
