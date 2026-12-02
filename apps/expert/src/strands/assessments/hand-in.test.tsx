// @vitest-environment jsdom
/*
 * A hand-in that may have gone through. Only the fact that it is uncertain is kept, in memory, for
 * one sign-in, account and attempt, across every page in that tab. While it is uncertain, nothing
 * says "not handed in": a later 400, 401, 403 or 404, or an attempt that looks open, does not
 * prove the earlier request cannot still finish. A new sign-in starts from what the server says.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { handInMaybe } from './hand-in';
import ResultPage from './result.page';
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
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const never = () => new Promise<never>(() => undefined);
const OTHER = '01936f3e-7b1a-7c3d-8e4f-0123456789cc';
const NOT_HANDED_IN = /were not handed in/i;
// What is said when only this request is known to have been refused.
const REFUSED = /hand-in request was refused/i;
const COULD_NOT_CONFIRM = /could not confirm whether your answers were handed in/i;

function failure(status: number, code: string, reason: string) {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
}
const bad = () => failure(400, 'BAD_REQUEST', 'invalid_input');
const forbidden = () => failure(403, 'FORBIDDEN', 'wrong_site');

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

const saved = (over: Parameters<typeof attemptView>[0] = {}) =>
  attemptView({
    revision: 7,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
    ...over,
  });

async function openReview(attemptId = ATTEMPT) {
  const view = saved();
  delivery.getAttempt.mutate.mockResolvedValue({
    ...view,
    progress: { ...view.progress, attemptId },
  });
  renderPage(<ReviewPage params={{ attemptId }} />);
  await later(0);
}

/** The first hand-in goes out and its reply never comes. */
async function lostReply() {
  delivery.submit.mutate.mockReturnValueOnce(never());
  click('Submit revision 7');
  click('Hand in');
  await later(15_000);
  expect(screen.getByRole('alert')).toHaveTextContent(COULD_NOT_CONFIRM);
}

describe('what Review says after a hand-in whose reply was lost', () => {
  it('never says "not handed in" after a 400 for the retry', async () => {
    await openReview();
    await lostReply();
    delivery.submit.mutate.mockRejectedValueOnce(bad());
    delivery.getResult.mutate.mockResolvedValue(
      resultView(
        {},
        { state: 'open', endReason: null, revision: 7, answers: { q1: choices('b') } },
      ),
    );
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(screen.getByRole('alert')).not.toHaveTextContent(NOT_HANDED_IN);
    expect(screen.getByRole('alert')).toHaveTextContent(COULD_NOT_CONFIRM);
  });

  it('remembers it across a refusal and Try again, which make a new page', async () => {
    await openReview();
    await lostReply();
    delivery.submit.mutate.mockRejectedValueOnce(forbidden());
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(screen.getByText(COULD_NOT_CONFIRM)).toBeInTheDocument();
    delivery.getAttempt.mutate.mockResolvedValue(saved());
    click('Try again');
    await later(0);
    delivery.submit.mutate.mockRejectedValueOnce(bad());
    delivery.getResult.mutate.mockResolvedValue(
      resultView(
        {},
        { state: 'open', endReason: null, revision: 7, answers: { q1: choices('b') } },
      ),
    );
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(screen.getByRole('alert')).not.toHaveTextContent(NOT_HANDED_IN);
    expect(screen.getByRole('alert')).toHaveTextContent(COULD_NOT_CONFIRM);
  });

  // The count is checked before Review closes, so this does not show that the count survives
  // leaving. `hand-in-live.test.tsx` > the message follows the store > goes from the attempt page
  // when the request gets its result, does: it reads the count from the attempt page after Review
  // has closed.
  it('remembers a hand-in that was still running when the person left Review', async () => {
    await openReview();
    delivery.submit.mutate.mockReturnValueOnce(never());
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(true);
    cleanup();
    await openReview();
    delivery.submit.mutate.mockRejectedValueOnce(bad());
    delivery.getResult.mutate.mockResolvedValue(
      resultView(
        {},
        { state: 'open', endReason: null, revision: 7, answers: { q1: choices('b') } },
      ),
    );
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(screen.getByRole('alert')).not.toHaveTextContent(NOT_HANDED_IN);
  });

  it('is not cleared by a later reply that says the answers changed', async () => {
    await openReview();
    await lostReply();
    delivery.submit.mutate.mockResolvedValueOnce({
      outcome: 'stale',
      attempt: progress({ revision: 8, answers: { q1: choices('a') } }),
    });
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(true);
    delivery.submit.mutate.mockRejectedValueOnce(bad());
    delivery.getResult.mutate.mockResolvedValue(
      resultView(
        {},
        { state: 'open', endReason: null, revision: 8, answers: { q1: choices('a') } },
      ),
    );
    // The new revision must be confirmed, or nothing is sent.
    fireEvent.click(screen.getByRole('checkbox', { name: /They are revision 8/ }));
    click('Submit revision 8');
    click('Hand in');
    await later(0);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('alert')).not.toHaveTextContent(NOT_HANDED_IN);
  });

  it.each([
    [401, 'UNAUTHORIZED', 'signed_out'],
    [403, 'FORBIDDEN', 'wrong_site'],
    [404, 'NOT_FOUND', 'not_found'],
  ] as const)(
    'passes the "could not confirm" note when the check after a lost reply gets a %i',
    async (status, code, reason) => {
      await openReview();
      await lostReply();
      delivery.submit.mutate.mockRejectedValueOnce(bad());
      delivery.getResult.mutate.mockRejectedValue(failure(status, code, reason));
      click('Submit revision 7');
      click('Hand in');
      await later(0);
      expect(screen.getByText(COULD_NOT_CONFIRM)).toBeInTheDocument();
      expect(screen.queryByText(NOT_HANDED_IN)).not.toBeInTheDocument();
    },
  );

  it('still tells the plain truth when nothing was uncertain', async () => {
    await openReview();
    delivery.submit.mutate.mockRejectedValueOnce(forbidden());
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(screen.getByText(REFUSED)).toBeInTheDocument();
    expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(false);
  });

  it('is only about the attempt it was sent for', async () => {
    await openReview();
    await lostReply();
    cleanup();
    delivery.submit.mutate.mockRejectedValueOnce(bad());
    await openReview(OTHER);
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSED);
  });

  it('is forgotten with the sign-in', async () => {
    await openReview();
    await lostReply();
    cleanup();
    resetKit();
    expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(false);
    await openReview();
    delivery.submit.mutate.mockRejectedValueOnce(bad());
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSED);
  });

  it('is still remembered when the deadline passes and the attempt looks open', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      saved({
        serverNow: '2026-12-01T10:00:00.000Z',
        dueAt: '2026-12-01T10:00:20.000Z',
        cutoffAt: '2026-12-01T10:00:25.000Z',
      }),
    );
    delivery.getResult.mutate.mockResolvedValue(
      resultView(
        {},
        { state: 'open', endReason: null, revision: 7, answers: { q1: choices('b') } },
      ),
    );
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    delivery.submit.mutate.mockReturnValueOnce(never());
    click('Submit revision 7');
    click('Hand in');
    await later(30_000);
    expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(true);
  });
});

describe('a clear final error that is not a refusal', () => {
  it('says the answers were not handed in when nothing was uncertain, and the count ends', async () => {
    await openReview();
    delivery.submit.mutate.mockRejectedValueOnce(bad());
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSED);
    expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(false);
    // Another page for the same attempt does not say a hand-in may still go through.
    cleanup();
    delivery.getAttempt.mutate.mockResolvedValue(saved());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(/may still go through/i)).not.toBeInTheDocument();
  });

  it('says it could not tell, never "not handed in", when the check after it also fails', async () => {
    await openReview();
    await lostReply();
    delivery.submit.mutate.mockRejectedValueOnce(bad());
    delivery.getResult.mutate.mockRejectedValue(new Error('offline'));
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    expect(screen.getByRole('alert')).toHaveTextContent(
      /We could not tell whether your answers were handed in/,
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent(NOT_HANDED_IN);
  });
});

describe('on the other pages', () => {
  async function lostThenLeave() {
    await openReview();
    await lostReply();
    cleanup();
  }

  it('the attempt page says a hand-in may still go through', async () => {
    await lostThenLeave();
    delivery.getAttempt.mutate.mockResolvedValue(saved());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(/hand-in you sent .* may still go through/i)).toBeInTheDocument();
  });

  it('the result page says it while the attempt still looks open', async () => {
    await lostThenLeave();
    delivery.getResult.mutate.mockResolvedValue(
      resultView(
        {},
        { state: 'open', endReason: null, revision: 7, answers: { q1: choices('b') } },
      ),
    );
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(/hand-in you sent .* may still go through/i)).toBeInTheDocument();
  });

  it('says nothing of the kind when nothing is uncertain', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(saved());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(/may still go through/i)).not.toBeInTheDocument();
  });
});
