// @vitest-environment jsdom
/*
 * Never delete the only copy of an unsaved answer without saying so. When a refusal means answers
 * must be cleared, only a counter is kept, in memory, for this sign-in and account: that answers
 * may not be saved. Never which attempt, and never the answers. The notice stays until the person
 * dismisses it, or the sign-in ends.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import { acquireQueue } from './attempt-queues';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  minePage,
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
const OTHER = '01936f3e-7b1a-7c3d-8e4f-0123456789cc';
// The notice's own words. The save status on the attempt page also says "may not be saved yet".
const CLEARED = /Some answers you typed in this tab may not be saved/i;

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

const view = () =>
  attemptView({
    revision: 4,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
  });

/** Answers typed on the attempt page whose save is on its way. The attempt page has gone. */
function unsavedBehind(attemptId = ATTEMPT) {
  const acquired = acquireQueue(
    { scope: currentScope() as never, accountId: 'account-1', attemptId, delivery },
    view() as never,
  );
  if ('refused' in acquired) throw new Error('refused');
  let reply: (value: unknown) => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  save.mockReturnValue(
    new Promise((resolve, reject) => {
      reply = resolve;
      fail = reject;
    }),
  );
  const detach = acquired.entry.attach(() => undefined);
  acquired.entry.queue.edit('q1', choices('a'));
  acquired.entry.queue.saveSoon();
  detach();
  return { queue: acquired.entry.queue, reply, fail };
}

describe.each(refusals)('answers cleared by a %i', (status, code, reason) => {
  const error = () => failure(status, code, reason);

  it('is said on the attempt, its review and its result, until dismissed', async () => {
    delivery.listMine.query.mockResolvedValue(minePage());
    renderPage(<Assessments />);
    await later(0);
    const behind = unsavedBehind();
    await act(async () => behind.fail(error()));
    await later(0);
    expect(behind.queue.getSnapshot().answers).toEqual({});
    cleanup();

    // Reopening the attempt shows older answers from the server, with a warning about the rest.
    delivery.getAttempt.mutate.mockResolvedValue(view());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(CLEARED)).toBeInTheDocument();
    expect(screen.getByText(CLEARED)).not.toHaveTextContent(/saved on the server|the server has/i);
    cleanup();

    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(CLEARED)).toBeInTheDocument();
    cleanup();

    delivery.getResult.mutate.mockResolvedValue(
      resultView({ next: 'nobody' }, { state: 'passed' }),
    );
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(CLEARED)).toBeInTheDocument();
    click('Dismiss');
    await later(0);
    expect(screen.queryByText(CLEARED)).not.toBeInTheDocument();
    cleanup();

    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(CLEARED)).not.toBeInTheDocument();
  });

  it('is said on the refusal page when the attempt page was open', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(view());
    save.mockReturnValue(
      new Promise((_resolve, reject) => setTimeout(() => reject(error()), 5_000)),
    );
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
    await later(6_000);
    expect(screen.getByText(CLEARED)).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    // Try again opens the page afresh. The notice stays until it is dismissed.
    delivery.getAttempt.mutate.mockResolvedValue(view());
    click('Try again');
    await later(0);
    expect(screen.getByText('Pick one colour')).toBeInTheDocument();
    expect(screen.getByText(CLEARED)).toBeInTheDocument();
  });

  it('stays when the page is shown under Strict Mode, and does not appear twice', async () => {
    delivery.listMine.query.mockResolvedValue(minePage());
    const behind = unsavedBehind();
    await act(async () => behind.fail(error()));
    delivery.getAttempt.mutate.mockResolvedValue(view());
    renderPage(
      <StrictMode>
        <AttemptPage params={{ attemptId: ATTEMPT }} />
      </StrictMode>,
    );
    await later(0);
    expect(screen.getAllByText(CLEARED)).toHaveLength(1);
  });

  // The notice is general: it does not say which attempt, so it shows on any assessment page.
  it('is the same general notice on a different attempt', async () => {
    const behind = unsavedBehind();
    await act(async () => behind.fail(error()));
    const other = view();
    delivery.getAttempt.mutate.mockResolvedValue({
      ...other,
      progress: { ...other.progress, attemptId: OTHER },
    });
    renderPage(<AttemptPage params={{ attemptId: OTHER }} />);
    await later(0);
    expect(screen.getByText('Protocol quiz')).toBeInTheDocument();
    expect(screen.getAllByText(CLEARED)).toHaveLength(1);
  });

  it('is gone when the sign-in ends', async () => {
    const behind = unsavedBehind();
    await act(async () => behind.fail(error()));
    resetKit();
    delivery.getAttempt.mutate.mockResolvedValue(view());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(CLEARED)).not.toBeInTheDocument();
  });

  it('is not said when there was nothing unsaved to lose', async () => {
    // A timed attempt, so the page checks it again after 30 seconds, and that check is refused.
    const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, s)).toISOString();
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        revision: 4,
        savedAt: '2026-12-01T10:42:00.000Z',
        answers: { q1: choices('b') },
        serverNow: at(0),
        dueAt: at(3_600),
        cutoffAt: at(3_605),
      }),
    );
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    delivery.getAttempt.mutate.mockRejectedValue(error());
    await later(30_000);
    // The refusal did happen: the page's content is gone. And nothing was unsaved, so no notice.
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(CLEARED)).not.toBeInTheDocument();
  });

  it('is not said, and not undone, by a reply that turns up after the answers were cleared', async () => {
    // Send 1 times out and is sent again. Send 2 is refused. Then send 1's reply turns up late.
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      view() as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    let first: (value: unknown) => void = () => undefined;
    let second: (reason: unknown) => void = () => undefined;
    save
      .mockReturnValueOnce(new Promise((resolve) => (first = resolve)))
      .mockReturnValueOnce(new Promise((_resolve, reject) => (second = reject)));
    acquired.entry.attach(() => undefined)();
    acquired.entry.queue.edit('q1', choices('a'));
    acquired.entry.queue.saveSoon();
    await later(16_500);
    expect(save).toHaveBeenCalledTimes(2);
    await act(async () => second(error()));
    await act(async () =>
      first({
        outcome: 'saved',
        attempt: progress({ revision: 5, answers: { q1: choices('a') } }),
      }),
    );
    expect(acquired.entry.queue.getSnapshot().answers).toEqual({});
    delivery.getAttempt.mutate.mockResolvedValue(view());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(CLEARED)).toBeInTheDocument();
  });
});

describe('answers that are kept', () => {
  const kept = [
    ['a final error that is not a refusal', failure(400, 'BAD_REQUEST', 'invalid_input')],
    ['a connection error', new Error('offline')],
  ] as const;

  it.each(kept)('are not cleared, and not flagged, after %s', async (_name, error) => {
    const behind = unsavedBehind();
    await act(async () => behind.fail(error));
    await later(0);
    expect(behind.queue.getSnapshot().answers).toEqual({ q1: choices('a') });
    expect(behind.queue.getSnapshot().stopped).toBe(false);
    delivery.getAttempt.mutate.mockResolvedValue(view());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(CLEARED)).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
  });

  it('are not cleared by a conflict', async () => {
    const behind = unsavedBehind();
    await act(async () =>
      behind.reply({
        outcome: 'stale',
        attempt: progress({ revision: 5, answers: { q1: choices('c') } }),
      }),
    );
    await later(0);
    expect(behind.queue.getSnapshot().conflicts).toHaveLength(1);
    expect(behind.queue.getSnapshot().answers['q1']).toEqual(choices('a'));
    delivery.getAttempt.mutate.mockResolvedValue(view());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(CLEARED)).not.toBeInTheDocument();
  });
});

describe('answers left when the attempt ends', () => {
  it('shows the notice when the page sees the end while its save is running (R13)', async () => {
    const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, s)).toISOString();
    delivery.getAttempt.mutate.mockResolvedValueOnce(
      attemptView({ revision: 4, serverNow: at(0), dueAt: at(600), cutoffAt: at(605) }),
    );
    save.mockReturnValue(new Promise(() => undefined));
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    click(/^Question 1, /);
    // The page's own 30-second check finds that the attempt has ended, while the save is running.
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({ state: 'waiting', revision: 4, serverNow: at(30) }),
    );
    await later(30_000);
    cleanup();
    delivery.getResult.mutate.mockResolvedValue(resultView({}, { state: 'waiting' }));
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(CLEARED)).toBeInTheDocument();
  });

  it('say they were not confirmed as saved before it ended, and not that they counted', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(view());
    let reply: (value: unknown) => void = () => undefined;
    save.mockReturnValue(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
    await later(0);
    // Another answer typed after that save went out is still unsaved when the attempt ends.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Apple' }));
    await act(async () =>
      reply({
        outcome: 'closed',
        attempt: progress({
          state: 'waiting',
          endReason: 'time_limit',
          revision: 5,
          savedAt: '2026-12-01T10:44:00.000Z',
          answers: { q1: choices('a') },
        }),
      }),
    );
    await later(0);
    cleanup();
    delivery.getResult.mutate.mockResolvedValue(resultView({ next: 'ops' }, { state: 'waiting' }));
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(CLEARED)).toBeInTheDocument();
    expect(screen.queryByText(/your answers counted/i)).not.toBeInTheDocument();
  });
});
