// @vitest-environment jsdom
/*
 * Late replies, one check at a time. `sendGuarded` ignores a reply, success or error, from before
 * a refusal, or after its caller gave up. A page's own checks stop a late success from reaching a
 * page that has gone, and stop the next check from being scheduled. No check has been turned off
 * to show that these tests fail without it, and some checks may hide each other.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import { acquireQueue, peekQueue } from './attempt-queues';
import { sendGuarded, type Guard } from './delivery-api';
import { attemptGateKey, gateFor } from './refusal-gate';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  mineStep,
  minePage,
  renderPage,
  resetKit,
  resultView,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();

function failure(status: number, code: string, reason: string) {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
}
const forbidden = () => failure(403, 'FORBIDDEN', 'wrong_site');

function held<T>() {
  let release: (value: T) => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { promise, release, fail };
}

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const gate = (key = attemptGateKey(ATTEMPT)) => gateFor(currentScope() as never, 'account-1', key);

describe('sendGuarded on its own', () => {
  function guardWithSpy() {
    const refuse = vi.fn((error: unknown) => gate().refuse(error));
    const guard: Guard = { gate: gate(), refuse };
    return { guard, refuse };
  }

  it('ignores a success that comes after a refusal', async () => {
    const { guard } = guardWithSpy();
    const request = held<string>();
    const sent = sendGuarded(guard, () => request.promise);
    gate().refuse(forbidden());
    request.release('late');
    expect(await sent).toEqual({ status: 'stale' });
  });

  it('ignores an error that comes after a refusal, and does not refuse again', async () => {
    const { guard, refuse } = guardWithSpy();
    const request = held<string>();
    const sent = sendGuarded(guard, () => request.promise);
    gate().refuse(forbidden());
    request.fail(forbidden());
    expect(await sent).toEqual({ status: 'stale' });
    expect(refuse).not.toHaveBeenCalled();
  });

  // `withTimeout` fails first with the caller's abort reason, not with the 403, because the abort
  // is what ends the wait. So the error `sendGuarded` sees is the abort, and with the check off it
  // would return `failed`, not `refused`. This is what the test shows.
  it('ignores the abort error when its caller has given up', async () => {
    const { guard, refuse } = guardWithSpy();
    const parent = new AbortController();
    const request = held<string>();
    const sent = sendGuarded(guard, () => request.promise, { parent: parent.signal });
    parent.abort();
    request.fail(forbidden());
    expect(await sent).toEqual({ status: 'stale' });
    expect(refuse).not.toHaveBeenCalled();
  });

  it('still refuses for an error from the same epoch', async () => {
    const { guard, refuse } = guardWithSpy();
    const sent = await sendGuarded(guard, () => Promise.reject(forbidden()));
    expect(sent).toEqual({ status: 'refused' });
    expect(refuse).toHaveBeenCalledTimes(1);
  });
});

describe('a late success reaches a page that has gone only if its own check is missing', () => {
  const timed = (due: number) =>
    attemptView({
      revision: 7,
      savedAt: '2026-12-01T10:42:00.000Z',
      answers: { q1: choices('b') },
      serverNow: at(0),
      dueAt: at(due),
      cutoffAt: at(due + 5),
    });

  /** A queue with nothing unsaved, so the page's replies are the only thing that can move it. */
  function idleQueue(view: ReturnType<typeof timed>) {
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      view as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    acquired.entry.attach(() => undefined)();
    return acquired.entry;
  }

  it('the end watch: a check that comes back after the page has closed is not passed on, and schedules nothing', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(timed(2));
    const check = held<unknown>();
    delivery.getResult.mutate.mockReturnValue(check.promise);
    const entry = idleQueue(timed(2));
    const page = renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await later(8_000);
    expect(delivery.getResult.mutate).toHaveBeenCalledTimes(1);
    page.unmount();
    const before = entry.current().dueAt;
    await act(async () =>
      check.release(
        resultView({}, { state: 'open', endReason: null, dueAt: at(5_000), cutoffAt: at(5_005) }),
      ),
    );
    await later(10_000);
    expect(entry.current().dueAt).toBe(before);
    expect(delivery.getResult.mutate).toHaveBeenCalledTimes(1);
  });

  it('the 30-second check: a success after the page has closed is not passed on', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(timed(1_000));
    const entry = idleQueue(timed(1_000));
    const page = renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    const check = held<unknown>();
    delivery.getAttempt.mutate.mockReturnValueOnce(check.promise);
    await later(30_000);
    page.unmount();
    const before = entry.current().dueAt;
    await act(async () =>
      check.release({
        ...timed(1_000),
        progress: { ...timed(1_000).progress, dueAt: at(9_000), cutoffAt: at(9_005) },
      }),
    );
    await later(0);
    expect(entry.current().dueAt).toBe(before);
  });
});

describe('a late success in a page that loads its own data', () => {
  it('Result stays refused when its first load turns up after the refusal', async () => {
    const first = held<unknown>();
    delivery.getResult.mutate.mockReturnValue(first.promise);
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await act(async () => void gate().refuse(forbidden()));
    await act(async () =>
      first.release(resultView({ feedback: 'Old private feedback' }, { state: 'passed' })),
    );
    await later(0);
    expect(screen.queryByText('Old private feedback')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('My assessments stays refused when its first load turns up after the refusal', async () => {
    const first = held<unknown>();
    delivery.listMine.query.mockReturnValue(first.promise);
    renderPage(<Assessments />);
    await later(0);
    await act(async () => void gate('mine').refuse(forbidden()));
    await act(async () =>
      first.release(minePage({ steps: [mineStep(ATTEMPT, 'Old private step')] })),
    );
    await later(0);
    expect(screen.queryByText('Old private step')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('My assessments: Load more that turns up after the refusal adds nothing', async () => {
    delivery.listMine.query.mockResolvedValueOnce(
      minePage({ steps: [mineStep(ATTEMPT, 'First step')], nextCursor: 'next' }),
    );
    renderPage(<Assessments />);
    await later(0);
    const more = held<unknown>();
    delivery.listMine.query.mockReturnValueOnce(more.promise);
    await act(async () => screen.getByRole('button', { name: 'Load more' }).click());
    await act(async () => void gate('mine').refuse(forbidden()));
    await act(async () => more.release(minePage({ steps: [mineStep('other', 'More private')] })));
    await later(0);
    expect(screen.queryByText('More private')).not.toBeInTheDocument();
    expect(screen.queryByText('First step')).not.toBeInTheDocument();
  });
});

it('keeps the attempt page unaffected by a 30-second check that turns up after it closed', async () => {
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({
      revision: 7,
      savedAt: '2026-12-01T10:42:00.000Z',
      answers: {},
      serverNow: at(0),
      dueAt: at(1_000),
      cutoffAt: at(1_005),
    }),
  );
  const page = renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  const entry = peekQueue(currentScope() as never, 'account-1', ATTEMPT);
  if (!entry) throw new Error('no queue');
  const check = held<unknown>();
  delivery.getAttempt.mutate.mockReturnValueOnce(check.promise);
  await later(30_000);
  page.unmount();
  const before = entry.current().dueAt;
  await act(async () =>
    check.release({
      progress: { ...entry.view.progress, dueAt: at(9_000), cutoffAt: at(9_005) },
    }),
  );
  await later(0);
  expect(entry.current().dueAt).toBe(before);
});
