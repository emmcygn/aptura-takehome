import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveQueue, type FlushResult, type Progress, type SaveReply } from './save-queue';

type A = { type: 'choices'; optionIds: string[] };
const pick = (id: string): A => ({ type: 'choices', optionIds: [id] });

function setup() {
  return new SaveQueue<A>({
    initial: { revision: 1, savedAt: null, answers: {} } as Progress<A>,
    send: () => new Promise<SaveReply<A, Progress<A>>>(() => undefined),
    newId: () => 'save-1',
  });
}

/** What flush gave back, or 'hung' if it had not finished a second later. */
async function outcome(queue: SaveQueue<A>) {
  const result = await Promise.race<FlushResult | 'hung'>([
    queue.flush(),
    vi.advanceTimersByTimeAsync(1_000).then(() => 'hung' as const),
  ]);
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('flush on a queue that has stopped', () => {
  it('fails at once when the queue was emptied', async () => {
    const queue = setup();
    queue.wipe();
    expect(await outcome(queue)).toEqual({ ok: false, reason: 'failed' });
  });

  it('fails at once when the queue stopped with answers that are not saved', async () => {
    const queue = setup();
    queue.edit('q1', pick('a'));
    queue.stop();
    expect(await outcome(queue)).toEqual({ ok: false, reason: 'failed' });
  });

  it('fails a flush that was waiting when the queue stopped', async () => {
    const queue = setup();
    queue.edit('q1', pick('a'));
    const waiting = queue.flush();
    queue.stop();
    expect(await waiting).toEqual({ ok: false, reason: 'failed' });
  });
});
