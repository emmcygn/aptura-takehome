// @vitest-environment jsdom
/*
 * After a hand-in whose reply was lost and a final error, Review asks how the attempt stands and
 * may say it is "still open right now". That is true only until the cutoff. After it, the attempt
 * may already be closed, so Review no longer says so. What stays true is said in both cases: a
 * hand-in sent earlier may still go through, and nothing says the answers were not handed in.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import ReviewPage from './review.page';
import { ATTEMPT, attemptView, choices, renderPage, resetKit, resultView, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const at = (seconds: number) =>
  new Date(Date.parse('2026-12-01T10:00:00.000Z') + seconds * 1_000).toISOString();
const STILL_OPEN = /still open right now/;
const MAY_GO_THROUGH = /A hand-in that was sent earlier may still go through/;
const NOT_HANDED_IN = /were not handed in/i;

function badRequest() {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status: 400 }), {
      error: {
        message: 'no',
        code: -32600,
        data: { code: 'BAD_REQUEST', httpStatus: 400, reason: 'invalid_input' },
      },
    }),
  });
}
const timed = { serverNow: at(0), dueAt: at(60), cutoffAt: at(65) };
const notice = () =>
  screen.getAllByRole('alert').find((element) => /handed in/.test(element.textContent ?? ''))!;

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ revision: 7, savedAt: at(0), answers: { q1: choices('b') }, ...timed }),
  );
  // The attempt still looks open, as far as any read can tell.
  delivery.getResult.mutate.mockResolvedValue(
    resultView(
      {},
      {
        state: 'open',
        endReason: null,
        revision: 7,
        answers: { q1: choices('b') },
        ...timed,
        serverNow: at(30),
      },
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('says "still open right now" only before the cutoff', async () => {
  renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  // The first hand-in gets no reply. The same revision again gets a final error.
  delivery.submit.mutate
    .mockReturnValueOnce(new Promise(() => undefined))
    .mockRejectedValueOnce(badRequest());
  fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
  fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
  await later(15_000);
  fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
  fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
  await later(0);
  expect(notice()).toHaveTextContent(STILL_OPEN);
  expect(notice()).toHaveTextContent(MAY_GO_THROUGH);

  // The cutoff passes, and the server has not said how the attempt ended.
  await later(55_000);
  expect(screen.getAllByText(/Time is up/).length).toBeGreaterThan(0);
  expect(notice()).not.toHaveTextContent(STILL_OPEN);
  expect(notice()).toHaveTextContent(/could not confirm whether your answers were handed in/i);
  expect(notice()).toHaveTextContent(MAY_GO_THROUGH);
  expect(document.body).not.toHaveTextContent(NOT_HANDED_IN);
});
