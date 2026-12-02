// @vitest-environment jsdom
/*
 * Review: what it says about a hand-in whose result it does not know, and extra time that first
 * reaches the page when it loads or reloads.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { peekQueue } from './attempt-queues';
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
const never = () => new Promise<never>(() => undefined);
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();

function failure(status: number, code: string, reason: string) {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
}

beforeEach(() => {
  resetKit();
  // After the cutoff the page asks what counted. Unless a test says otherwise, still open.
  delivery.getResult.mutate.mockResolvedValue(
    resultView({}, { state: 'open', endReason: null, revision: 7, answers: { q1: choices('b') } }),
  );
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const saved = (over: Parameters<typeof attemptView>[0] = {}) =>
  attemptView({
    revision: 7,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
    ...over,
  });

describe('a hand-in whose reply was lost', () => {
  const refusals = [
    [401, 'UNAUTHORIZED', 'signed_out'],
    [403, 'FORBIDDEN', 'wrong_site'],
    [404, 'NOT_FOUND', 'not_found'],
  ] as const;

  it.each(refusals)(
    'does not claim the answers were not handed in when the retry gets a %i, and asks nothing more',
    async (status, code, reason) => {
      delivery.getAttempt.mutate.mockResolvedValue(saved());
      renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
      await later(0);
      delivery.submit.mutate
        .mockRejectedValueOnce(new Error('offline'))
        .mockRejectedValueOnce(failure(status, code, reason));
      click('Submit revision 7');
      click('Hand in');
      await later(0);
      click('Submit revision 7');
      click('Hand in');
      await later(0);
      expect(screen.getByRole('alert')).toHaveTextContent(
        /could not confirm whether your answers/i,
      );
      expect(screen.getByRole('alert')).not.toHaveTextContent(/were not handed in/i);
      // After a refusal there is no automatic follow-up.
      expect(delivery.getResult.mutate).not.toHaveBeenCalled();
    },
  );

  it('still says plainly that nothing was handed in when the first hand-in was refused outright', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(saved());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    delivery.submit.mutate.mockRejectedValueOnce(failure(403, 'FORBIDDEN', 'wrong_site'));
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(screen.getByRole('alert')).toHaveTextContent(/hand-in request was refused/i);
  });

  it('after a timeout then a 400 and an open attempt, describes only what the check shows', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(saved());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    delivery.submit.mutate
      .mockReturnValueOnce(never())
      .mockRejectedValueOnce(failure(400, 'BAD_REQUEST', 'invalid_input'));
    delivery.getResult.mutate.mockResolvedValue(
      resultView(
        {},
        { state: 'open', endReason: null, revision: 7, answers: { q1: choices('b') } },
      ),
    );
    click('Submit revision 7');
    click('Hand in');
    await later(15_000);
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    const alert = screen.getByRole('alert');
    expect(alert).not.toHaveTextContent(/were not handed in/i);
    expect(alert).toHaveTextContent(/still open/i);
    expect(alert).toHaveTextContent(/could not confirm/i);
  });
});

/** The attempt page was open with a deadline of 40 seconds. Then the expert went to Review. */
async function attemptThenReview(reviewView: () => ReturnType<typeof attemptView>) {
  delivery.getAttempt.mutate.mockResolvedValue(
    saved({ serverNow: at(0), dueAt: at(40), cutoffAt: at(45) }),
  );
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  cleanup();
  await later(20_000);
  delivery.getAttempt.mutate.mockResolvedValue(reviewView());
  renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
}
const queue = () => peekQueue(currentScope() as never, 'account-1', ATTEMPT)?.queue;

async function backToAnswersAndEdit(how: 'waiting' | 'failing') {
  cleanup();
  delivery.getAttempt.mutate.mockImplementation(
    how === 'waiting' ? never : () => Promise.reject(new Error('offline')),
  );
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  const red = screen.getByRole('radio', { name: 'Red' });
  expect(red).toBeEnabled();
  save.mockReturnValue(never());
  fireEvent.click(red);
  fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
  await later(0);
  expect(save).toHaveBeenCalledTimes(1);
}

describe('extra time that first arrives when Review loads', () => {
  const extended = () => saved({ serverNow: at(20), dueAt: at(100), cutoffAt: at(105) });

  it.each(['waiting', 'failing'] as const)(
    'reaches the queue, so editing works when going back while reading the attempt is %s',
    async (how) => {
      await attemptThenReview(extended);
      // Review has been open for 25 seconds, so its own 30-second check has not run. The old
      // deadline (40 seconds) has gone by. The queue was told about the new one by the first load.
      await later(25_000);
      expect(queue()?.getSnapshot().locked).toBe(false);
      await backToAnswersAndEdit(how);
      // And it locks at the new deadline.
      await later(60_000);
      expect(queue()?.getSnapshot().locked).toBe(true);
    },
  );

  // Review's countdown already starts from the first load's time, so this does not show the update
  // is needed: the reload test below ("extra time that first arrives when Review reloads") does.
  it("shows the new time in Review's own timer", async () => {
    await attemptThenReview(extended);
    expect(screen.getByRole('timer')).toHaveTextContent(/Time left 1:(19|20)/);
  });
});

describe('extra time that first arrives when Review reloads', () => {
  it.each(['waiting', 'failing'] as const)(
    'reaches the queue, and the timer, when going back while reading the attempt is %s',
    async (how) => {
      // An answer typed on the attempt page is still being saved when the expert goes to Review.
      const old = { serverNow: at(0), dueAt: at(40), cutoffAt: at(45) };
      delivery.getAttempt.mutate.mockResolvedValue(saved(old));
      renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
      await later(0);
      let reply: (value: unknown) => void = () => undefined;
      save.mockReturnValue(new Promise((resolve) => (reply = resolve)));
      fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
      fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
      await later(0);
      cleanup();
      await later(10_000);
      renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
      await later(0);
      // Ops added time while the answer was being saved. Once it is saved, Review reads the
      // attempt again, and that read is the first to carry the new deadline.
      delivery.getAttempt.mutate.mockResolvedValue(
        saved({ serverNow: at(10), dueAt: at(100), cutoffAt: at(105) }),
      );
      await act(async () =>
        reply({
          outcome: 'saved',
          attempt: progress({ ...old, revision: 8, answers: { q1: choices('a') } }),
        }),
      );
      await later(0);
      expect(screen.getByRole('timer')).toHaveTextContent(/Time left 1:(29|30)/);
      expect(queue()?.getSnapshot().locked).toBe(false);
      // The old cutoff has gone by. Going back to answers still allows editing.
      await later(40_000);
      expect(queue()?.getSnapshot().locked).toBe(false);
      await backToAnswersAndEdit(how);
    },
  );
});

// No reply here ends the attempt, so this does not show that any check against moving the browser
// is needed. It only shows that taking in added time does not navigate.
it('does not move the browser while Review takes in time that was added', async () => {
  await attemptThenReview(() => saved({ serverNow: at(20), dueAt: at(100), cutoffAt: at(105) }));
  expect(navigation.go).not.toHaveBeenCalled();
});
