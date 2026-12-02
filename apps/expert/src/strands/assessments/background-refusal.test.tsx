// @vitest-environment jsdom
/*
 * A save started on the attempt page can be refused while another page for the same attempt is
 * open. The queue and every page for the attempt share one gate, so the refusal empties the queue
 * and takes the private data off whichever page is showing.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { acquireQueue } from './attempt-queues';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  renderPage,
  resetKit,
  resultView,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const OTHER = '01936f3e-7b1a-7c3d-8e4f-0123456789cc';

const refusals = [
  [401, 'UNAUTHORIZED', 'signed_out'],
  [403, 'FORBIDDEN', 'wrong_site'],
  [404, 'NOT_FOUND', 'not_found'],
] as const;

function refused(status: number, code: string, reason: string) {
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

const reviewView = () =>
  attemptView({
    revision: 7,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
  });

/** A save started on the attempt page: answers typed, and the save is on its way. */
function saveOnItsWay() {
  const view = reviewView();
  const acquired = acquireQueue(
    { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
    view as never,
  );
  if ('refused' in acquired) throw new Error('queue refused');
  let fail: (error: unknown) => void = () => undefined;
  rpc.assessments.delivery.saveAnswers.mutate.mockReturnValue(
    new Promise((_resolve, reject) => {
      fail = reject;
    }),
  );
  const detach = acquired.entry.attach(() => undefined);
  acquired.entry.queue.edit('q1', choices('a'));
  acquired.entry.queue.saveSoon();
  // The attempt page has gone. The queue carries on saving.
  detach();
  return { queue: acquired.entry.queue, fail };
}

describe.each(refusals)(
  'a save refused with %i while another page is open',
  (status, code, reason) => {
    const error = () => refused(status, code, reason);

    it('takes the private data off the review page', async () => {
      const save = saveOnItsWay();
      delivery.getAttempt.mutate.mockResolvedValue(reviewView());
      renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
      await later(0);
      expect(screen.getByText('Blue')).toBeInTheDocument();
      await act(async () => save.fail(error()));
      await later(0);
      expect(screen.queryByText('Blue')).not.toBeInTheDocument();
      expect(screen.queryByText('Protocol quiz')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Submit revision/ })).not.toBeInTheDocument();
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(save.queue.getSnapshot().answers).toEqual({});
    });

    it('takes the private data off the result page', async () => {
      const save = saveOnItsWay();
      delivery.getResult.mutate.mockResolvedValue(
        resultView(
          { feedback: 'Good work on the protocol.', next: 'nobody' },
          { state: 'passed', savedAt: '2026-12-01T10:44:00.000Z', answers: { q1: choices('b') } },
        ),
      );
      renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
      await later(0);
      expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
      await act(async () => save.fail(error()));
      await later(0);
      expect(screen.queryByText('Good work on the protocol.')).not.toBeInTheDocument();
      expect(screen.queryByText('Blue')).not.toBeInTheDocument();
      expect(screen.queryByText('Protocol quiz')).not.toBeInTheDocument();
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });

    it('leaves the page for another attempt alone', async () => {
      const save = saveOnItsWay();
      delivery.getResult.mutate.mockResolvedValue(
        resultView(
          { feedback: 'Another attempt feedback.', next: 'nobody' },
          {
            attemptId: OTHER,
            state: 'passed',
            savedAt: '2026-12-01T10:44:00.000Z',
            answers: {},
          },
        ),
      );
      renderPage(<ResultPage params={{ attemptId: OTHER }} />);
      await later(0);
      await act(async () => save.fail(error()));
      await later(0);
      expect(screen.getByText('Another attempt feedback.')).toBeInTheDocument();
    });
  },
);
