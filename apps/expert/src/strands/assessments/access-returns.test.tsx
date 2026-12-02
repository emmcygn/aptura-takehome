// @vitest-environment jsdom
/*
 * Access can come back (N3, N4). An `access_ended` that a queue knows about may be old, so:
 * - a notice for a new loss still shows after access returns, even if an earlier one was dismissed
 *   (N3), and only a newer `open` after `access_ended` allows that: a late, older `open` or any
 *   other change of state does not;
 * - a page that attaches to such a queue does not end it by itself: it waits for a new reply, and
 *   still acts at once on a new `access_ended` and on permanent endings (N4).
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import { acquireQueue } from './attempt-queues';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  minePage,
  navigation,
  progress,
  renderPage,
  resetKit,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const NOTICE = /Some answers you typed in this tab may not be saved/i;
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, seconds)).toISOString();

const httpError = (status: number, code: string, reason: string) =>
  new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
const forbidden = () => httpError(403, 'FORBIDDEN', 'wrong_site');
const finalError = () => httpError(400, 'BAD_REQUEST', 'invalid_input');

const ended = (revision: number, seconds: number) =>
  progress({
    state: 'access_ended',
    endReason: 'access_ended',
    revision,
    serverNow: at(seconds),
  }) as never;
const open = (revision: number, seconds: number) =>
  progress({ state: 'open', revision, serverNow: at(seconds) }) as never;
const waiting = (revision: number, seconds: number) =>
  progress({
    state: 'waiting',
    endReason: 'handed_in',
    revision,
    serverNow: at(seconds),
  }) as never;

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.listMine.query.mockResolvedValue(minePage());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** A queue whose page has gone, holding an answer whose save is on its way. */
function behind(view = attemptView({ revision: 4, serverNow: at(0) })) {
  const acquired = acquireQueue(
    { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
    view as never,
  );
  if ('refused' in acquired) throw new Error('refused');
  const entry = acquired.entry;
  save.mockReturnValue(new Promise(() => undefined));
  entry.attach(() => undefined)();
  entry.queue.edit('q1', choices('a'));
  entry.queue.saveSoon();
  return entry;
}

describe('a new loss after access comes back (N3)', () => {
  /** Access ends, the save fails for good, the notice shows and is dismissed. */
  async function noticeDismissed() {
    save.mockRejectedValue(finalError());
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      attemptView({ revision: 4, serverNow: at(0) }) as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    const entry = acquired.entry;
    entry.attach(() => undefined)();
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await later(0);
    entry.observe(ended(5, 10));
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    return entry;
  }

  /** The save works, then a new answer is cleared by a 403. */
  async function newLoss(entry: Awaited<ReturnType<typeof noticeDismissed>>) {
    save.mockReset();
    save.mockResolvedValueOnce({
      outcome: 'saved',
      attempt: progress({ revision: 7, answers: { q1: choices('a') }, serverNow: at(30) }),
    });
    entry.queue.retryNow();
    await later(0);
    expect(entry.queue.getSnapshot().dirty).toBe(false);
    save.mockRejectedValueOnce(forbidden());
    entry.queue.edit('q1', choices('b'));
    entry.queue.saveSoon();
    await later(0);
  }

  it('shows a second notice after access returns with a newer open', async () => {
    const entry = await noticeDismissed();
    entry.observe(open(6, 20));
    await newLoss(entry);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  // These two lose the answers again at once (a wipe) instead of waiting for a save to work. A
  // save that works is a newer `open`, which is exactly what the first test is about.
  it('shows no second notice for a late, older open', async () => {
    const entry = await noticeDismissed();
    entry.observe(open(3, 5));
    entry.queue.wipe();
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  // A save's own closing reply closes the queue, and a closed queue can take no more edits. A newer
  // `open` that comes later cannot make that same loss a new one.
  it('does not show the same loss twice when the queue was closed by its own save', async () => {
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      attemptView({ revision: 4, serverNow: at(0) }) as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    const entry = acquired.entry;
    entry.attach(() => undefined)();
    save.mockResolvedValue({
      outcome: 'access_ended',
      attempt: progress({
        state: 'access_ended',
        endReason: 'access_ended',
        revision: 5,
        serverNow: at(10),
      }),
    });
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await later(0);
    expect(entry.queue.getSnapshot().closed).not.toBeNull();
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    entry.observe(open(6, 20));
    entry.end();
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('shows no second notice when the state changes in some other way', async () => {
    const entry = await noticeDismissed();
    entry.observe(waiting(6, 20));
    entry.queue.wipe();
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe('a page that attaches to a queue that knows of access_ended (N4)', () => {
  function held() {
    let release: (value: unknown) => void = () => undefined;
    const promise = new Promise((resolve) => (release = resolve));
    return { promise, release };
  }

  it('keeps the queue and the answers while the new load is on its way', async () => {
    const entry = behind();
    entry.observe(ended(5, 10));
    const load = held();
    delivery.getAttempt.mutate.mockReturnValue(load.promise);
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(entry.queue.getSnapshot().stopped).toBe(false);
    expect(entry.queue.getSnapshot().answers).toEqual({ q1: choices('a') });
    expect(entry.queue.getSnapshot().saving).toBe(true);
    expect(navigation.go).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
  });

  it('keeps going when the load says the attempt is open again', async () => {
    const entry = behind();
    entry.observe(ended(5, 10));
    const load = held();
    delivery.getAttempt.mutate.mockReturnValue(load.promise);
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await act(async () => load.release(attemptView({ revision: 6, serverNow: at(20) })));
    await later(0);
    expect(entry.queue.getSnapshot().stopped).toBe(false);
    expect(entry.queue.getSnapshot().answers).toEqual({ q1: choices('a') });
    expect(navigation.go).not.toHaveBeenCalled();
  });

  it('ends at once when the load is a new access_ended', async () => {
    const entry = behind();
    entry.observe(ended(5, 10));
    const load = held();
    delivery.getAttempt.mutate.mockReturnValue(load.promise);
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await act(async () =>
      load.release(attemptView({ state: 'access_ended', revision: 6, serverNow: at(20) })),
    );
    await later(0);
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    });
  });

  it('still opens Result for a permanent ending the queue already knows', async () => {
    const entry = behind();
    entry.observe(waiting(5, 10));
    delivery.getAttempt.mutate.mockReturnValue(new Promise(() => undefined));
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    });
  });
});
