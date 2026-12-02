// @vitest-environment jsdom
/*
 * A queue entry that has been cleared (N9) holds nothing private. After a refusal or after the
 * sign-in ends, a page that is hidden can still hold the entry, so its `view` and `current()`
 * have no questions and no answers, a late reply cannot bring them back, and no page handler is
 * called for a released entry.
 *
 * Copies the queue owns, found by reading `attempt-queues.ts` and `save-queue.ts`:
 *   1. `view` (the attempt as last loaded: title, questions, answers);
 *   2. `latest` (progress with answers, returned by `current()`);
 *   3. `firstView`, the argument, which no closure keeps once the entry is built;
 *   4. the save queue's `options.initial` (progress with answers);
 *   5. the save queue's draft, saved answers and in-flight request (already cleared by `wipe`);
 *   6. the deadline, which keeps times only.
 * What this file cannot see: the React props and state of a page that is still mounted (`Runner`
 * keeps the `view` it was given, and the loader keeps its loaded data). That is a private copy
 * outside the queue.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import type { ApiScope } from '../../trpc';
import { acquireQueue, type QueueEntry } from './attempt-queues';
import type { AttemptView } from './delivery-api';
import { attemptView, choices, progress } from './test-kit';

const PRIVATE = /Pick one colour|Pick the fruit|Red|Blue|Apple|Rock|Read each question/;

function setup() {
  const ended = new AbortController();
  const scope = { gone: ended.signal } as unknown as ApiScope;
  const sends: Array<{ resolve: (reply: unknown) => void; reject: (error: unknown) => void }> = [];
  const delivery = {
    saveAnswers: {
      mutate: () =>
        new Promise((resolve, reject) => {
          sends.push({ resolve, reject });
        }),
    },
  };
  const view = attemptView({
    revision: 4,
    answers: { q1: choices('b') },
  }) as unknown as AttemptView;
  const acquired = acquireQueue(
    { scope, accountId: 'u1', attemptId: 'a1', delivery: delivery as never },
    view,
  );
  if ('refused' in acquired) throw new Error('refused');
  const handler = vi.fn();
  acquired.entry.attach(handler)();
  handler.mockClear();
  const attached = vi.fn();
  acquired.entry.attach(attached);
  attached.mockClear();
  acquired.entry.queue.edit('q1', choices('a'));
  acquired.entry.queue.saveSoon();
  return { ended, scope, sends, entry: acquired.entry, view, attached };
}

function holdsNothing(entry: QueueEntry) {
  expect(entry.view.content.items).toEqual([]);
  expect(entry.view.progress.answers).toEqual({});
  expect(entry.current().answers).toEqual({});
  expect(JSON.stringify(entry.view)).not.toMatch(PRIVATE);
  expect(JSON.stringify(entry.current())).not.toMatch(PRIVATE);
  expect(JSON.stringify(entry.queue.getSnapshot())).not.toMatch(PRIVATE);
}

const refusal = () =>
  new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status: 403 }), {
      error: {
        message: 'no',
        code: -32003,
        data: { code: 'FORBIDDEN', httpStatus: 403, reason: 'wrong_site' },
      },
    }),
  });

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('an entry that a hidden page still holds after it was cleared (N9)', () => {
  it('after a refusal has no questions and no answers', async () => {
    const { entry, sends } = setup();
    await act(async () => sends[0]?.reject(refusal()));
    expect(entry.queue.getSnapshot().wiped).toBe(true);
    holdsNothing(entry);
  });

  it('after the sign-in ends has no questions and no answers', async () => {
    const { entry, ended } = setup();
    await act(async () => ended.abort());
    expect(entry.queue.getSnapshot().wiped).toBe(true);
    holdsNothing(entry);
  });

  it('cannot get them back from a late reply, a fresh copy or a new page', async () => {
    const { entry, sends, view, attached } = setup();
    await act(async () => sends[0]?.reject(refusal()));
    const late = {
      outcome: 'saved',
      attempt: progress({ revision: 9, answers: { q1: choices('a') } }),
    };
    await act(async () => sends[0]?.resolve(late));
    entry.refresh(view);
    entry.observe(late.attempt as never);
    const handler = vi.fn();
    const detach = entry.attach(handler);
    detach();
    holdsNothing(entry);
    expect(handler).not.toHaveBeenCalled();
    // A page that was attached before the entry was cleared is not called either.
    expect(attached).not.toHaveBeenCalled();
  });
});
