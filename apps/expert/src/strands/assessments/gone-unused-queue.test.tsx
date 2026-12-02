// @vitest-environment jsdom
/*
 * A hidden page can make its queue while it is drawn, and never run an effect. Only React then
 * holds the queue, so it must be emptied through the gate's weak link when the sign-in ends.
 *
 * The test keeps only a `WeakRef` to the queue. It runs the garbage collector before the sign-in
 * ends, so a queue that is still there is there because React holds it. If it is not there, the
 * test fails: it would prove nothing. The page is a small component with the same kind of state as
 * the attempt page. This does not show that the app reaches this moment by itself, or when a
 * browser frees the memory.
 */
import { cleanup, render } from '@testing-library/react';
import { Activity, useEffect, useState } from 'react';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { acquireQueue, peekQueue, type Acquired, type QueueEntry } from './attempt-queues';
import { lostNoticeFor } from './lost-answers';
import { ATTEMPT, attemptView, choices, progress } from './test-kit';

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

const ACCOUNT = 'account-1';
const PRIVATE = /optionIds|Protocol quiz|Pick one colour|"q1"/;

afterEach(() => cleanup());

/** Everything in a queue that could hold an answer, a question or a title, and any work waiting. */
function read(entry: QueueEntry) {
  const { answers, conflicts, status, closed, failure, ...rest } = entry.queue.getSnapshot();
  return {
    text: JSON.stringify([answers, conflicts, status, closed, entry.view, entry.current()]),
    failure,
    saving: rest.saving,
    retrying: rest.retrying,
    waiting: rest.waiting,
    dirty: rest.dirty,
    flushing: rest.flushing,
    stopped: rest.stopped,
    status: entry.status,
    allowed: entry.allowed,
  };
}

it('is emptied while the sign-in is still ending, with only React holding it', async () => {
  const ended = new AbortController();
  const scope = { gone: ended.signal } as never;
  // Plain functions, so nothing remembers what they were given.
  let saves = 0;
  let effects = 0;
  const delivery = {
    saveAnswers: {
      mutate: () => {
        saves += 1;
        return new Promise<never>(() => undefined);
      },
    },
  } as never;
  let made = 0;
  let link: WeakRef<QueueEntry> | undefined;

  function make(): Acquired {
    made += 1;
    const view = attemptView({
      revision: 4,
      savedAt: '2026-12-01T10:42:00.000Z',
      answers: { q1: choices('b') },
    });
    const acquired = acquireQueue(
      { scope, accountId: ACCOUNT, attemptId: ATTEMPT, delivery },
      view as never,
    );
    if ('entry' in acquired) link = new WeakRef(acquired.entry);
    return acquired;
  }
  function Page() {
    const [acquired] = useState(make);
    useEffect(() => {
      effects += 1;
      if ('entry' in acquired) return acquired.entry.attach(() => undefined);
      return undefined;
    }, [acquired]);
    return null;
  }
  const view = render(
    <Activity mode="hidden">
      <Page />
    </Activity>,
  );
  // React draws hidden content later, when it has nothing else to do.
  await vi.waitFor(() => expect(made).toBe(1));
  await settle();
  collect();
  await settle();
  collect();

  // Read inside functions of their own, so no variable here holds the queue.
  const look = () => {
    const entry = link!.deref();
    return entry ? read(entry) : 'the queue is not in memory';
  };
  const before = look();
  expect(before).toMatchObject({ status: 'new', allowed: true, stopped: false });
  expect((before as ReturnType<typeof read>).text).toMatch(PRIVATE);
  expect([effects, saves]).toEqual([0, 0]);
  expect(peekQueue(scope, ACCOUNT, ATTEMPT)).toBeUndefined();

  await settle();
  collect();
  const inside: Array<ReturnType<typeof look>> = [];
  ended.signal.addEventListener('abort', () => inside.push(look()));
  ended.abort();
  expect(inside).toHaveLength(1);
  // If this is the text, the queue could not be read, and the test has proved nothing.
  const cleared = {
    failure: null,
    saving: false,
    retrying: false,
    waiting: false,
    dirty: false,
    flushing: false,
    stopped: true,
    allowed: false,
  };
  expect(inside[0]).toMatchObject(cleared);
  expect((inside[0] as ReturnType<typeof read>).text).not.toMatch(PRIVATE);

  // Nothing that comes late can put anything back.
  const fill = () => {
    const entry = link!.deref();
    if (!entry) throw new Error('the queue is not in memory');
    entry.observe(progress({ revision: 9, answers: { q1: choices('a') } }) as never);
    entry.refresh(attemptView({ revision: 9, answers: { q1: choices('a') } }) as never);
    entry.endedForGood();
    expect(entry.queue.edit('q1', choices('a'))).toBe(false);
    entry.queue.saveSoon();
    entry.queue.retryNow();
    void entry.queue.flush();
    let heard = 0;
    entry.attach(() => (heard += 1))();
    expect(heard).toBe(0);
  };
  fill();
  const after = look();
  expect(after).toMatchObject({ ...cleared, status: 'gone' });
  expect((after as ReturnType<typeof read>).text).not.toMatch(PRIVATE);
  expect([effects, saves]).toEqual([0, 0]);
  expect(peekQueue(scope, ACCOUNT, ATTEMPT)).toBeUndefined();
  expect(lostNoticeFor(scope, ACCOUNT).getSnapshot()).toBe(0);
  view.unmount();
});

it('takes nothing back from a save that was out when the sign-in ended', async () => {
  // The unanswered save also holds this queue, so this does not show that only React holds it.
  const ended = new AbortController();
  const scope = { gone: ended.signal } as never;
  let reply: (value: unknown) => void = () => undefined;
  let cancelled: AbortSignal | undefined;
  const delivery = {
    saveAnswers: {
      mutate: (_input: unknown, options: { signal: AbortSignal }) => {
        cancelled = options.signal;
        return new Promise((resolve) => (reply = resolve));
      },
    },
  } as never;
  const acquired = acquireQueue(
    { scope, accountId: ACCOUNT, attemptId: ATTEMPT, delivery },
    attemptView({ revision: 4, answers: { q1: choices('b') } }) as never,
  );
  if ('refused' in acquired) throw new Error(acquired.refused);
  const { entry } = acquired;
  entry.queue.edit('q1', choices('a'));
  entry.queue.saveSoon();
  entry.queue.edit('q2', choices('c'));
  expect(read(entry)).toMatchObject({ saving: true, dirty: true, status: 'new' });

  const inside: Array<ReturnType<typeof read>> = [];
  ended.signal.addEventListener('abort', () => inside.push(read(entry)));
  ended.abort();
  expect(cancelled!.aborted).toBe(true);
  reply({ outcome: 'saved', attempt: progress({ revision: 5, answers: { q1: choices('a') } }) });
  await settle();
  for (const seen of [inside[0]!, read(entry)]) {
    expect(seen).toMatchObject({ saving: false, waiting: false, dirty: false, stopped: true });
    expect(seen.text).not.toMatch(PRIVATE);
  }
});
