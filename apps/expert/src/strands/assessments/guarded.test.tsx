// @vitest-environment jsdom
/*
 * Every request about a page records the gate's epoch when it is sent. An error from an older
 * epoch is ignored, and a refusal from the same epoch clears the page's data even if the page has
 * since been closed or hidden.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, renderHook, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Activity, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { peekQueue } from './attempt-queues';
import { useLoaded, withTimeout } from './delivery-api';
import { attemptGateKey, gateFor } from './refusal-gate';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  navigation,
  progress,
  renderPage,
  resetKit,
  resultView,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
const never = () => new Promise<never>(() => undefined);

const refusals = [
  [401, 'UNAUTHORIZED', 'signed_out'],
  [403, 'FORBIDDEN', 'wrong_site'],
  [404, 'NOT_FOUND', 'not_found'],
] as const;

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

const gate = () => gateFor(currentScope() as never, 'account-1', attemptGateKey(ATTEMPT));
const refuseNow = (error: unknown = forbidden()) => act(async () => void gate().refuse(error));
/** What the page's own guard does with a refusal: tell the gate, and empty the queue. */
const refuseAndWipe = () =>
  act(async () => {
    gate().refuse(forbidden());
    peekQueue(currentScope() as never, 'account-1', ATTEMPT)?.queue.wipe();
  });

function Switch({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<'visible' | 'hidden'>('visible');
  return (
    <>
      <button onClick={() => setMode(mode === 'visible' ? 'hidden' : 'visible')}>toggle</button>
      <Activity mode={mode}>{children}</Activity>
    </>
  );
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

const reviewView = (due = 600) =>
  attemptView({
    revision: 7,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
    serverNow: at(0),
    dueAt: at(due),
    cutoffAt: at(due + 5),
  });
const untimed = () =>
  attemptView({
    revision: 7,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
  });

const lateKinds = ['refusal', 'success'] as const;
type Late = (typeof lateKinds)[number];

/** What the held request does when it finally comes back. */
function arrive(request: ReturnType<typeof held<unknown>>, kind: Late, success: unknown) {
  return act(async () =>
    kind === 'refusal' ? request.fail(forbidden()) : request.release(success),
  );
}

/*
 * In each case below the page that sent the request is gone by the time the reply comes, and the
 * page's own `stopped` flag also ignores a late success. So a late success here does not show that
 * `sendGuarded`'s epoch check is needed: `late-loads.test.tsx` > sendGuarded on its own does.
 * These tests show what the person sees: nothing from the old reply reaches the new page.
 */
describe.each(lateKinds)('a late %s from before the page was refused and opened again', (kind) => {
  const endedProgress = () =>
    progress({
      state: 'waiting',
      endReason: 'handed_in',
      revision: 8,
      dueAt: null,
      cutoffAt: null,
    });

  it('leaves the review page alone when it is its 30-second check', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    const refresh = held<unknown>();
    delivery.getAttempt.mutate.mockReturnValueOnce(refresh.promise);
    await later(30_000);
    await refuseNow();
    delivery.getAttempt.mutate.mockResolvedValue(untimed());
    click('Try again');
    await later(0);
    expect(screen.getByText('Blue')).toBeInTheDocument();
    await arrive(refresh, kind, { ...reviewView(), progress: endedProgress() });
    await later(0);
    expect(screen.getByText('Blue')).toBeInTheDocument();
    expect(navigation.go).not.toHaveBeenCalled();
  });

  it('leaves the review page alone when it is its check after the cutoff', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(reviewView(2));
    const check = held<unknown>();
    delivery.getResult.mutate.mockReturnValue(check.promise);
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await later(8_000);
    expect(delivery.getResult.mutate).toHaveBeenCalled();
    await refuseNow();
    delivery.getAttempt.mutate.mockResolvedValue(untimed());
    click('Try again');
    await later(0);
    expect(screen.getByText('Blue')).toBeInTheDocument();
    await arrive(check, kind, resultView({}, { state: 'waiting' }));
    await later(0);
    expect(screen.getByText('Blue')).toBeInTheDocument();
    expect(navigation.go).not.toHaveBeenCalled();
  });

  it('leaves the answers on the attempt page alone when it is its 30-second check', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    const refresh = held<unknown>();
    delivery.getAttempt.mutate.mockReturnValueOnce(refresh.promise);
    await later(30_000);
    // On the attempt page a refusal also empties the queue, as the page's own guard does.
    await refuseAndWipe();
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    click('Try again');
    await later(0);
    save.mockReturnValue(never());
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    await arrive(refresh, kind, { ...reviewView(), progress: endedProgress() });
    await later(0);
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
    expect(
      peekQueue(currentScope() as never, 'account-1', ATTEMPT)?.queue.getSnapshot().stopped,
    ).toBe(false);
    expect(navigation.go).not.toHaveBeenCalled();
  });

  it('leaves the answers on the attempt page alone when it is its check after the cutoff', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(reviewView(2));
    const check = held<unknown>();
    delivery.getResult.mutate.mockReturnValue(check.promise);
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await later(8_000);
    expect(delivery.getResult.mutate).toHaveBeenCalled();
    // On the attempt page a refusal also empties the queue, as the page's own guard does.
    await refuseAndWipe();
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    click('Try again');
    await later(0);
    save.mockReturnValue(never());
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    await arrive(check, kind, resultView({}, { state: 'waiting' }));
    await later(0);
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
    expect(
      peekQueue(currentScope() as never, 'account-1', ATTEMPT)?.queue.getSnapshot().stopped,
    ).toBe(false);
  });

  const updating = () =>
    resultView(
      { feedback: 'Good work on the protocol.', application: { id: 'a', state: 'updating' } },
      { state: 'passed', savedAt: '2026-12-01T10:44:00.000Z', answers: { q1: choices('b') } },
    );

  it('leaves the result page alone when it is a poll', async () => {
    delivery.getResult.mutate.mockResolvedValue(updating());
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    const poll = held<unknown>();
    delivery.getResult.mutate.mockReturnValueOnce(poll.promise);
    await later(2_000);
    await refuseNow();
    delivery.getResult.mutate.mockResolvedValue(updating());
    click('Try again');
    await later(0);
    expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
    await arrive(poll, kind, resultView({ feedback: 'Different.' }, { state: 'not_passed' }));
    await later(0);
    expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
  });

  it('leaves the result page alone when it is Check again', async () => {
    delivery.getResult.mutate.mockResolvedValue(updating());
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await later(60_000);
    const check = held<unknown>();
    delivery.getResult.mutate.mockReturnValueOnce(check.promise);
    click('Check again');
    await later(0);
    await refuseNow();
    delivery.getResult.mutate.mockResolvedValue(updating());
    click('Try again');
    await later(0);
    expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
    await arrive(check, kind, resultView({ feedback: 'Different.' }, { state: 'not_passed' }));
    await later(0);
    expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
  });

  it('leaves the review page alone when it is the check after a lost hand-in reply', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(untimed());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    delivery.submit.mutate
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(failure(400, 'BAD_REQUEST', 'invalid_input'));
    const check = held<unknown>();
    delivery.getResult.mutate.mockReturnValueOnce(check.promise);
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    await refuseNow();
    delivery.getAttempt.mutate.mockResolvedValue(untimed());
    click('Try again');
    await later(0);
    expect(screen.getByText('Blue')).toBeInTheDocument();
    await arrive(check, kind, resultView({}, { state: 'waiting' }));
    await later(0);
    expect(screen.getByText('Blue')).toBeInTheDocument();
    expect(navigation.go).not.toHaveBeenCalled();
  });
});

describe.each(refusals)('a %i that arrives after the page has gone', (status, code, reason) => {
  const error = () => failure(status, code, reason);

  /** The attempt page with an unsaved answer, and a request that is still running. */
  async function open(due: number) {
    delivery.getAttempt.mutate.mockResolvedValue(reviewView(due));
    save.mockReturnValue(never());
  }
  const typeAnswer = async () => {
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
    await later(0);
  };
  const expectRefused = (queue: ReturnType<typeof peekQueue>) => {
    expect(gate().getSnapshot().refused).toBe(true);
    expect(queue?.queue.getSnapshot().wiped).toBe(true);
  };

  it('still refuses when it is a 30-second check and the page was closed', async () => {
    await open(600);
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await typeAnswer();
    const queue = peekQueue(currentScope() as never, 'account-1', ATTEMPT);
    const refresh = held<unknown>();
    delivery.getAttempt.mutate.mockReturnValueOnce(refresh.promise);
    await later(30_000);
    cleanup();
    await act(async () => refresh.fail(error()));
    expectRefused(queue);
  });

  it('still refuses when it is a 30-second check and the page was hidden', async () => {
    await open(600);
    renderPage(
      <Switch>
        <AttemptPage params={{ attemptId: ATTEMPT }} />
      </Switch>,
    );
    await later(0);
    await typeAnswer();
    const queue = peekQueue(currentScope() as never, 'account-1', ATTEMPT);
    const refresh = held<unknown>();
    delivery.getAttempt.mutate.mockReturnValueOnce(refresh.promise);
    await later(30_000);
    click('toggle');
    await later(0);
    await act(async () => refresh.fail(error()));
    expectRefused(queue);
  });

  it('still refuses when it is a check after the cutoff and the page was closed', async () => {
    await open(2);
    const check = held<unknown>();
    delivery.getResult.mutate.mockReturnValue(check.promise);
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await typeAnswer();
    const queue = peekQueue(currentScope() as never, 'account-1', ATTEMPT);
    await later(8_000);
    expect(delivery.getResult.mutate).toHaveBeenCalled();
    cleanup();
    await act(async () => check.fail(error()));
    expectRefused(queue);
  });

  it('still refuses when it is a check after the cutoff and the page was hidden', async () => {
    await open(2);
    const check = held<unknown>();
    delivery.getResult.mutate.mockReturnValue(check.promise);
    renderPage(
      <Switch>
        <AttemptPage params={{ attemptId: ATTEMPT }} />
      </Switch>,
    );
    await later(0);
    await typeAnswer();
    const queue = peekQueue(currentScope() as never, 'account-1', ATTEMPT);
    await later(8_000);
    click('toggle');
    await later(0);
    await act(async () => check.fail(error()));
    expectRefused(queue);
  });
});

describe('an automatic reload and a refusal', () => {
  const guardFor = () => {
    const g = gateFor(currentScope() as never, 'account-1', 'hook-test');
    return { gate: g, refuse: g.refuse };
  };

  it('is not allowed to open a refused page again, even when the refusal comes just before it runs', async () => {
    const guard = guardFor();
    const load = vi.fn().mockResolvedValue('first');
    const { result } = renderHook(() => useLoaded(load, 'k', guard));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(load).toHaveBeenCalledTimes(1);
    // The page reloads itself, and the refusal arrives before that reload gets to run.
    await act(async () => {
      (result.current as unknown as { refresh: () => void }).refresh();
      guard.gate.refuse(forbidden());
    });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(load).toHaveBeenCalledTimes(1);
    expect(result.current.state.status).toBe('error');
  });

  it('is not allowed to open a refused page again for a Try again clicked before the refusal', async () => {
    const guard = guardFor();
    const load = vi.fn().mockResolvedValue('first');
    const { result } = renderHook(() => useLoaded(load, 'k', guard));
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(async () => {
      result.current.reload();
      guard.gate.refuse(forbidden());
    });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(load).toHaveBeenCalledTimes(1);
    expect(result.current.state.status).toBe('error');
    // A click after the refusal does open it.
    await act(async () => result.current.reload());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current.state.status).toBe('ready');
  });
});

describe('a request that is given a time limit', () => {
  it('clears its timer and its listener when it finishes', async () => {
    const parent = new AbortController();
    const remove = vi.spyOn(parent.signal, 'removeEventListener');
    const before = vi.getTimerCount();
    const result = await withTimeout(() => Promise.resolve('done'), parent.signal);
    expect(result).toBe('done');
    expect(vi.getTimerCount()).toBe(before);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('clears its timer when the request fails too', async () => {
    const before = vi.getTimerCount();
    await expect(withTimeout(() => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(vi.getTimerCount()).toBe(before);
  });
});
