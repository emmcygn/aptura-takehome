// @vitest-environment jsdom
/*
 * Time can be added while the expert is on the review page. The attempt's queue must hear about it,
 * so going back to the answers lets them edit straight away, even if reading the attempt again is
 * slow or fails.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { peekQueue } from './attempt-queues';
import { attemptGateKey, gateFor } from './refusal-gate';
import ReviewPage from './review.page';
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
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const never = () => new Promise<never>(() => undefined);

const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
const timed = (now: number, due: number) =>
  attemptView({
    revision: 2,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
    serverNow: at(now),
    dueAt: at(due),
    cutoffAt: at(due + 5),
  });
const queue = () => peekQueue(currentScope() as never, 'account-1', ATTEMPT)?.queue;

beforeEach(() => {
  resetKit();
  // After the cutoff the page asks what counted. Unless a test says otherwise, it is still open.
  delivery.getResult.mutate.mockResolvedValue(resultView({}, { state: 'open', endReason: null }));
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The attempt page was open, then the expert went to review. The queue stays behind. */
async function openAttemptThenReview(due: number) {
  delivery.getAttempt.mutate.mockResolvedValue(timed(0, due));
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  cleanup();
  renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
}

/** Back to the answers, with reading the attempt held up for good. */
async function backToAnswers() {
  cleanup();
  delivery.getAttempt.mutate.mockReturnValue(never());
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
}

async function canEdit() {
  const red = screen.getByRole('radio', { name: 'Red' });
  expect(red).toBeEnabled();
  save.mockReturnValue(never());
  fireEvent.click(red);
  fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
  await later(0);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0]?.[0]).toMatchObject({ changes: { q1: choices('a') } });
}

it('lets the expert edit after time was added on Review before the old deadline', async () => {
  await openAttemptThenReview(40);
  delivery.getAttempt.mutate.mockResolvedValue(timed(30, 100));
  await later(30_000);
  await later(20_000);
  // The old deadline (40 seconds) has gone by. The queue was told there is more time.
  expect(queue()?.getSnapshot().locked).toBe(false);
  await backToAnswers();
  await canEdit();
});

it('lets the expert edit after time was added on Review after the old deadline', async () => {
  await openAttemptThenReview(40);
  await later(45_000);
  expect(queue()?.getSnapshot().locked).toBe(true);
  delivery.getAttempt.mutate.mockResolvedValue(timed(60, 120));
  await later(30_000);
  expect(queue()?.getSnapshot().locked).toBe(false);
  await backToAnswers();
  await canEdit();
});

it('still locks at the new deadline', async () => {
  await openAttemptThenReview(40);
  delivery.getAttempt.mutate.mockResolvedValue(timed(30, 100));
  await later(30_000);
  await later(75_000);
  expect(queue()?.getSnapshot().locked).toBe(true);
});

// The refusal wipes the queue the page held, so a late reply alone has no queue to reach. What can
// go wrong is a queue made afterwards: the person tries again, opens the attempt, and the old
// hand-in reply then turns up. It must not move the new queue's deadline.
it('does not pass an old hand-in reply to the queue of a page opened after the refusal', async () => {
  await openAttemptThenReview(600);
  const gate = gateFor(currentScope() as never, 'account-1', attemptGateKey(ATTEMPT));
  let late: (value: unknown) => void = () => undefined;
  delivery.submit.mutate.mockReturnValueOnce(
    new Promise((resolve) => {
      late = resolve;
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Submit revision 2' }));
  fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
  await later(0);
  await act(
    async () =>
      void gate.refuse(
        new TRPCClientError('no', {
          cause: new HttpFailure(new Response(null, { status: 403 }), {
            error: {
              message: 'no',
              code: -32003,
              data: { code: 'FORBIDDEN', httpStatus: 403, reason: 'wrong_site' },
            },
          }),
        }),
      ),
  );
  // Try again, then on to the attempt: a new queue.
  delivery.getAttempt.mutate.mockResolvedValue(timed(30, 600));
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await later(0);
  cleanup();
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  const fresh = peekQueue(currentScope() as never, 'account-1', ATTEMPT);
  const heard = vi.spyOn(fresh!, 'observe');
  await act(async () =>
    late({
      outcome: 'submitted',
      attempt: progress({
        revision: 2,
        state: 'open',
        serverNow: at(40),
        dueAt: at(9_000),
        cutoffAt: at(9_005),
      }),
    }),
  );
  await later(0);
  expect(heard).not.toHaveBeenCalled();
});
