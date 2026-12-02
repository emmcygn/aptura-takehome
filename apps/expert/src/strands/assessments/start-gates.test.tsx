// @vitest-environment jsdom
/*
 * Start reads the newest attempt once, to learn whether it has ended for good. The reply counts
 * only if neither Start's own gate nor the attempt's gate was refused, or opened again, since the
 * read was sent. That holds whether Start is still open or has been closed.
 *
 * A refusal of the attempt clears its queue. So that this cannot hide a late reply, those tests
 * open the gate again and put a new queue there, which a late reply would wrongly end.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { acquireQueue, peekQueue, type QueueEntry } from './attempt-queues';
import { lostNoticeFor } from './lost-answers';
import { attemptGateKey, gateFor } from './refusal-gate';
import StartStep from './start-step.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  progress,
  renderPage,
  resetKit,
  resultView,
  rpc,
  STEP,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const getResult = delivery.getResult.mutate;
const ACCOUNT = 'account-1';
const PERMANENT = ['waiting', 'passed', 'not_passed', 'no_result', 'cancelled'];
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 0))));

const GATES = {
  "Start's": `start:${JSON.stringify({ kind: 'application_step', applicationStepId: STEP })}`,
  "the attempt's": attemptGateKey(ATTEMPT),
} as const;
type Which = keyof typeof GATES;
const gate = (which: Which) => gateFor(currentScope() as never, ACCOUNT, GATES[which]);
const notices = (scope = currentScope()) => lostNoticeFor(scope as never, ACCOUNT).getSnapshot();
const registered = () => peekQueue(currentScope() as never, ACCOUNT, ATTEMPT);

function refusal() {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status: 403 }), {
      error: {
        message: 'no',
        code: -32003,
        data: { code: 'FORBIDDEN', httpStatus: 403, reason: 'wrong_site' },
      },
    }),
  });
}

/** A queue with a conflict. Only hearing that the attempt ended can make it raise a notice. */
async function conflicted(scope = currentScope()): Promise<QueueEntry> {
  delivery.saveAnswers.mutate.mockResolvedValue({
    outcome: 'stale',
    attempt: progress({
      revision: 5,
      serverNow: '2026-12-01T10:00:01.000Z',
      answers: { q1: choices('b') },
    }),
  });
  const acquired = acquireQueue(
    { scope: scope as never, accountId: ACCOUNT, attemptId: ATTEMPT, delivery },
    attemptView({ revision: 4 }) as never,
  );
  if ('refused' in acquired) throw new Error(acquired.refused);
  const { entry } = acquired;
  entry.attach(() => undefined)();
  entry.queue.edit('q1', choices('a'));
  entry.queue.saveSoon();
  await settle();
  expect(entry.queue.getSnapshot().conflicts).toHaveLength(1);
  return entry;
}

/** Opens Start and leaves its read of the attempt unanswered. */
async function openStart(place: 'open' | 'closed') {
  let reply: (value: unknown) => void = () => undefined;
  getResult.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
  delivery.getStart.mutate.mockResolvedValue({
    state: { status: 'blocked', reason: 'result_pending' },
    serverNow: '2026-12-01T10:00:00.000Z',
    assessment: null,
    latestAttemptId: ATTEMPT,
    applicationId: null,
  });
  renderPage(<StartStep params={{ applicationStepId: STEP }} />);
  await settle();
  expect(getResult).toHaveBeenCalledTimes(1);
  // A later read, from a page that loads again, is never answered, so it changes nothing.
  getResult.mockReturnValue(new Promise(() => undefined));
  if (place === 'closed') cleanup();
  return async (state = 'waiting') => {
    await act(async () => reply(resultView({}, { state })));
    await settle();
  };
}

/** Whether the queue has been told that the attempt ended for good. */
function told(entry: QueueEntry) {
  const ended = vi.fn();
  entry.attach(() => undefined, ended)();
  return ended.mock.calls.length > 0;
}

beforeEach(() => resetKit());
afterEach(() => cleanup());

const orders = (['open', 'closed'] as const).flatMap((place) =>
  (Object.keys(GATES) as Which[]).map((which) => [place, which] as const),
);

describe('Start is %s when the read is answered', () => {
  it.each(orders)('Start %s: %s gate refused, then the reply: not used', async (place, which) => {
    let entry = await conflicted();
    const reply = await openStart(place);
    act(() => void gate(which).refuse(refusal()));
    expect(registered() === undefined).toBe(which === "the attempt's");
    if (which === "the attempt's") {
      act(() => gate(which).reopen());
      entry = await conflicted();
    }
    const known = notices();
    expect(known).toBe(which === "the attempt's" ? 1 : 0);
    await reply();
    expect(told(entry)).toBe(false);
    expect(notices()).toBe(known);
  });

  it.each(orders)(
    'Start %s: %s gate refused and opened again, then the reply: not used',
    async (place, which) => {
      let entry = await conflicted();
      const reply = await openStart(place);
      act(() => {
        gate(which).refuse(refusal());
        gate(which).reopen();
      });
      if (which === "the attempt's") entry = await conflicted();
      const known = notices();
      await reply();
      expect(told(entry)).toBe(false);
      expect(notices()).toBe(known);
    },
  );

  it.each(orders)('Start %s: the reply, then %s gate refused: one notice', async (place, which) => {
    const entry = await conflicted();
    const reply = await openStart(place);
    await reply();
    expect(notices()).toBe(1);
    act(() => void gate(which).refuse(refusal()));
    await settle();
    expect(notices()).toBe(1);
    expect(registered() === undefined).toBe(which === "the attempt's");
    if (which === "the attempt's") expect(entry.queue.getSnapshot().answers).toEqual({});
    else expect(told(entry)).toBe(true);
  });
});

describe('a reply that comes after Start has closed', () => {
  it.each(PERMANENT)('counts when it says %s, if nothing was refused', async (state) => {
    const entry = await conflicted();
    const reply = await openStart('closed');
    await reply(state);
    expect(told(entry)).toBe(true);
    expect(notices()).toBe(1);
  });

  it.each(['open', 'access_ended'])('changes nothing when it says %s', async (state) => {
    const entry = await conflicted();
    const reply = await openStart('closed');
    await reply(state);
    expect(told(entry)).toBe(false);
    expect(notices()).toBe(0);
  });

  it('makes no queue if the attempt no longer has one', async () => {
    const entry = await conflicted();
    const reply = await openStart('closed');
    entry.end();
    const known = notices();
    await reply();
    expect(registered()).toBeUndefined();
    expect(notices()).toBe(known);
  });

  it('counts only for its own read when Start has been opened again', async () => {
    const entry = await conflicted();
    const reply = await openStart('closed');
    renderPage(<StartStep params={{ applicationStepId: STEP }} />);
    await settle();
    // The new view sends its own read, once. The old one still counts, because nothing was refused.
    expect(getResult).toHaveBeenCalledTimes(2);
    await reply();
    expect(told(entry)).toBe(true);
    expect(notices()).toBe(1);
  });

  it('does not touch a new sign-in on the same account', async () => {
    const first = currentScope();
    await conflicted();
    const reply = await openStart('closed');
    // `resetKit` ends the first sign-in, starts another, and leaves the old read unanswered.
    resetKit();
    expect(currentScope()).not.toBe(first);
    const entry = await conflicted();
    await reply();
    expect(told(entry)).toBe(false);
    expect([notices(first), notices()]).toEqual([0, 0]);
    expect(entry.queue.getSnapshot().answers['q1']).toEqual(choices('a'));
  });
});
