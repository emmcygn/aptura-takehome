// @vitest-environment jsdom
/*
 * A 401, 403 or 404 about an attempt means it is not this person's to hold. Whatever request it
 * comes back on, the answers held for that attempt are emptied at once, with their retries and
 * timers, and a late reply cannot bring them back.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { acquireQueue } from './attempt-queues';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import StartStep from './start-step.page';
import {
  ATTEMPT,
  STEP,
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

const refusals = [
  [401, 'UNAUTHORIZED', 'signed_out'],
  [403, 'FORBIDDEN', 'wrong_site'],
  [404, 'NOT_FOUND', 'not_found'],
] as const;

function refusal(status: number, code: string, reason: string) {
  const data = { code, httpStatus: status, reason };
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data },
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

/** Answers typed earlier, with their save still on its way, held by nobody but the queue. */
function heldAnswers(view = attemptView()) {
  const acquired = acquireQueue(
    { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
    view as never,
  );
  if ('refused' in acquired) throw new Error('queue refused');
  let late: (value: unknown) => void = () => undefined;
  save.mockReturnValue(
    new Promise((resolve) => {
      late = resolve;
    }),
  );
  acquired.entry.attach(() => undefined);
  acquired.entry.queue.edit('q1', choices('a'));
  acquired.entry.queue.saveSoon();
  return { queue: acquired.entry.queue, late };
}

async function expectEmptied(held: ReturnType<typeof heldAnswers>) {
  const snap = held.queue.getSnapshot();
  expect(snap.stopped).toBe(true);
  expect(snap.answers).toEqual({});
  expect(snap.dirty).toBe(false);
  // A reply that was still on its way cannot put the answer back, and nothing is sent again.
  await act(async () =>
    held.late({
      outcome: 'saved',
      attempt: progress({ revision: 1, answers: { q1: choices('a') } }),
    }),
  );
  await later(60_000);
  expect(held.queue.getSnapshot().answers).toEqual({});
  expect(held.queue.getSnapshot().revision).toBe(0);
  expect(save).toHaveBeenCalledTimes(1);
}

describe.each(refusals)('a %i on a request about the attempt', (status, code, reason) => {
  const error = () => refusal(status, code, reason);

  it('empties the held answers when the attempt page cannot load it', async () => {
    const held = heldAnswers();
    delivery.getAttempt.mutate.mockRejectedValue(error());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await expectEmptied(held);
  });

  it('empties the held answers when the review page cannot load it', async () => {
    const held = heldAnswers();
    delivery.getAttempt.mutate.mockRejectedValue(error());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await expectEmptied(held);
  });

  it('empties the held answers when the result page cannot load it', async () => {
    const held = heldAnswers();
    delivery.getResult.mutate.mockRejectedValue(error());
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await expectEmptied(held);
  });

  it('empties the held answers when a refresh of the result is refused', async () => {
    delivery.getResult.mutate.mockResolvedValueOnce(
      resultView(
        { application: { id: 'a', state: 'updating' } },
        { state: 'passed', savedAt: '2026-12-01T10:44:00.000Z', answers: {} },
      ),
    );
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    const held = heldAnswers();
    delivery.getResult.mutate.mockRejectedValue(error());
    await later(2_000);
    await expectEmptied(held);
  });

  it('empties the answers on the page when the 30-second refresh is refused', async () => {
    const now = Date.parse('2026-12-01T10:00:00.000Z');
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        serverNow: new Date(now).toISOString(),
        dueAt: new Date(now + 600_000).toISOString(),
        cutoffAt: new Date(now + 605_000).toISOString(),
      }),
    );
    save.mockReturnValue(new Promise(() => undefined));
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
    await later(0);
    delivery.getAttempt.mutate.mockRejectedValue(error());
    await later(30_000);
    // The page is replaced by the error: no questions, no answers, nothing private.
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Pick one colour')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Red' })).not.toBeInTheDocument();
    // The save that hung was sent again after 15 seconds. Once emptied, nothing more goes out.
    const sent = save.mock.calls.length;
    await later(60_000);
    expect(save).toHaveBeenCalledTimes(sent);
  });

  it('empties the answers on the page when the check after the cutoff is refused', async () => {
    const now = Date.parse('2026-12-01T10:00:00.000Z');
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        serverNow: new Date(now).toISOString(),
        dueAt: new Date(now + 2_000).toISOString(),
        cutoffAt: new Date(now + 7_000).toISOString(),
      }),
    );
    save.mockReturnValue(new Promise(() => undefined));
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
    delivery.getResult.mutate.mockRejectedValue(error());
    await later(8_000);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Pick one colour')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    const sent = save.mock.calls.length;
    await later(60_000);
    expect(save).toHaveBeenCalledTimes(sent);
  });

  it('says a hand-in was refused, and does not leave the page', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        revision: 7,
        savedAt: '2026-12-01T10:42:00.000Z',
        answers: { q1: choices('a') },
      }),
    );
    delivery.submit.mutate.mockRejectedValue(error());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(0);
    expect(screen.getByRole('alert')).toHaveTextContent(/hand-in request was refused/);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(1);
  });

  it('shows a refused Start, and the next press is a new start, not a repeat', async () => {
    delivery.getStart.mutate.mockResolvedValue({
      state: { status: 'ready' },
      serverNow: '2026-12-01T10:00:00.000Z',
      assessment: {
        id: STEP,
        title: 'Protocol quiz',
        kind: 'quiz',
        instructions: '',
        itemCount: 2,
        rules: {
          passScore: 60,
          maxAttempts: null,
          retakeCooldownHours: null,
          timeLimitSeconds: null,
          resultValidDays: null,
        },
        timeLimitWithExtraSeconds: null,
        attemptsLeft: null,
        extraTime: { status: 'none', percent: null },
        currentPass: null,
      },
      latestAttemptId: null,
      applicationId: null,
    });
    delivery.start.mutate.mockRejectedValue(error());
    renderPage(<StartStep params={{ applicationStepId: STEP }} />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Start quiz' }));
    await later(0);
    // The page is replaced by the refusal, and says nothing about repeating the same start.
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('alert')).not.toHaveTextContent(/will not start a second attempt/);
    expect(screen.queryByRole('button', { name: 'Start quiz' })).not.toBeInTheDocument();
    // Trying again loads the page, and the next Start is a new one, not a repeat of the refused one.
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Start quiz' }));
    await later(0);
    const [first, second] = delivery.start.mutate.mock.calls.map(([input]) => input);
    expect(second.requestId).not.toBe(first.requestId);
  });
});
