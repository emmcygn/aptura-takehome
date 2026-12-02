// @vitest-environment jsdom
/*
 * After the server's cutoff nothing can be saved, so what the attempt page and Review show must
 * not offer or suggest anything that needs a save. Before the cutoff everything is as it was.
 * - Conflicts: the versions are still shown, with neutral wording, and there are no buttons.
 * - Question labels and their accessible names: "Saved", "May not be saved" (also for a save that
 *   is out or whose result is unknown, never "Not saved"), "Not saved" only for an answer never
 *   sent, and "Differs". No "yet" and no "Saving…".
 * - Review: the "go back", "still being saved" and "wait a moment" texts, and "Submit the same
 *   revision again", are replaced by what is known.
 * Every mock stops after a fixed number of calls and every run has a fixed number of steps.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { acquireQueue } from './attempt-queues';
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
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
const TIME_UP =
  "Time is up. Your latest answers may not be saved. We can't confirm yet whether this attempt was handed in.";
/** Moves the clock in small steps so the page draws between them, as in a browser. */
const until = async (seconds: number) => {
  for (let step = 0; step < seconds * 4; step += 1) await later(250);
};

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.getResult.mutate.mockResolvedValue(
    resultView({}, { state: 'open', revision: 4, serverNow: at(0) }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const attempt = () =>
  attemptView({ revision: 4, serverNow: at(0), dueAt: at(10), cutoffAt: at(15) });

async function openAttempt() {
  delivery.getAttempt.mutate.mockResolvedValue(attempt());
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
  await later(900);
}

describe('a conflict', () => {
  const stale = () =>
    Promise.resolve({
      outcome: 'stale',
      attempt: progress({
        revision: 5,
        answers: { q1: choices('b') },
        serverNow: at(1),
        dueAt: at(10),
        cutoffAt: at(15),
      }),
    });

  it('has Use saved and Keep mine before the cutoff', async () => {
    save.mockImplementation(stale);
    await openAttempt();
    expect(screen.getByRole('button', { name: 'Use saved answer for question 1' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Keep my answer for question 1' })).toBeVisible();
    expect(screen.getByText(/Choose which to keep/)).toBeVisible();
  });

  it('still shows both versions after the cutoff, with no buttons and no choice to make', async () => {
    save.mockImplementation(stale);
    await openAttempt();
    await until(16);
    expect(screen.getByText(/Your version:/)).toBeVisible();
    expect(screen.getByText(/Saved version:/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /Use saved/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Keep my answer/ })).not.toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(/Choose which|Use saved|Keep mine/);
  });
});

describe('question labels', () => {
  beforeEach(() => {
    // The save never gets an answer, and a hard stop on the number of calls.
    save.mockImplementation(() =>
      save.mock.calls.length > 40
        ? new Promise(() => undefined)
        : Promise.reject(new TypeError('Network unreachable')),
    );
  });

  it('say "May not be saved yet" before the cutoff, as they did', async () => {
    await openAttempt();
    await later(500);
    expect(screen.getByRole('button', { name: 'Question 1, may not be saved yet' })).toBeVisible();
  });

  it('say "May not be saved" after it, and never "Not saved" for a save whose result is unknown', async () => {
    await openAttempt();
    await until(16);
    expect(screen.getByRole('button', { name: 'Question 1, may not be saved' })).toBeVisible();
    expect(screen.getByText('May not be saved')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Question 1, not saved/ })).not.toBeInTheDocument();
    expect(screen.queryByText('May not be saved yet')).not.toBeInTheDocument();
    expect(screen.queryByText('Saving…')).not.toBeInTheDocument();
    expect(screen.queryByText('Not saved yet')).not.toBeInTheDocument();
  });

  it('say "Saved" for a saved answer, before and after', async () => {
    save.mockReset();
    save.mockResolvedValue({
      outcome: 'saved',
      attempt: progress({
        revision: 5,
        answers: { q1: choices('a') },
        savedAt: at(1),
        serverNow: at(1),
        dueAt: at(10),
        cutoffAt: at(15),
      }),
    });
    await openAttempt();
    await later(500);
    expect(screen.getByRole('button', { name: 'Question 1, saved' })).toBeVisible();
    await until(16);
    expect(screen.getByRole('button', { name: 'Question 1, saved' })).toBeVisible();
  });
});

// P7: a final Submit error just before the cutoff. Only that request is known to have been
// refused, never that the attempt was not handed in, and after the cutoff no advice to try again.
describe('Review after a final Submit error, across the cutoff', () => {
  const error = (status: number, code: string, reason: string) =>
    new TRPCClientError('no', {
      cause: new HttpFailure(new Response(null, { status }), {
        error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
      }),
    });

  it('says only this request was refused, with its advice before the cutoff and none after', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        revision: 7,
        savedAt: at(0),
        answers: { q1: choices('b') },
        serverNow: at(0),
        dueAt: at(10),
        cutoffAt: at(15),
      }),
    );
    delivery.submit.mutate.mockRejectedValue(error(400, 'BAD_REQUEST', 'invalid_input'));
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(0);
    expect(screen.getByText(/Your hand-in request was refused\./)).toBeVisible();
    expect(document.body.textContent ?? '').toMatch(/try again/i);
    await until(16);
    const text = document.body.textContent ?? '';
    expect(text).toMatch(/Your hand-in request was refused\./);
    expect(text).toMatch(/We can't confirm yet whether this attempt was handed in\./);
    expect(text).not.toMatch(/try again|were not handed in|Check the answers below/i);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(1);
  });

  it('the blank-answer choice and "if you hand in now" are gone after the cutoff', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({ revision: 7, serverNow: at(0), dueAt: at(10), cutoffAt: at(15) }),
    );
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByRole('checkbox')).toBeVisible();
    expect(document.body.textContent ?? '').toMatch(/If you hand in now/);
    await until(16);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(/If you hand in now/);
  });
});

describe('Review', () => {
  async function withUnsavedAnswer(view: ReturnType<typeof attemptView>) {
    delivery.getAttempt.mutate.mockResolvedValue(view);
    // The queue was made earlier, while there was plenty of time, and the answer typed then. Review
    // then opens on a copy that is already past the cutoff.
    const earlier = attemptView({
      revision: 7,
      serverNow: at(0),
      dueAt: at(600),
      cutoffAt: at(605),
    });
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      earlier as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    save.mockReturnValue(new Promise(() => undefined));
    acquired.entry.attach(() => undefined)();
    acquired.entry.queue.edit('q1', choices('a'));
    acquired.entry.queue.saveSoon();
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
  }

  it('says the answers are still being saved, before the cutoff, as it did', async () => {
    await withUnsavedAnswer(
      attemptView({ revision: 7, serverNow: at(0), dueAt: at(600), cutoffAt: at(605) }),
    );
    expect(screen.getByText(/still being saved/)).toBeVisible();
  });

  it('says what is known after the cutoff, and not "wait a moment" or "go back"', async () => {
    await withUnsavedAnswer(
      attemptView({ revision: 7, serverNow: at(30), dueAt: at(10), cutoffAt: at(15) }),
    );
    expect(screen.getAllByText(TIME_UP).length).toBeGreaterThan(0);
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/still being saved|wait a moment|Go back to your answers/);
  });

  it('stops saying "Submit the same revision again" once the cutoff has passed', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        revision: 7,
        savedAt: at(0),
        answers: { q1: choices('b') },
        serverNow: at(0),
        dueAt: at(10),
        cutoffAt: at(15),
      }),
    );
    delivery.submit.mutate.mockRejectedValue(new TypeError('Network unreachable'));
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(0);
    expect(screen.getByText(/Submit the same revision again/)).toBeVisible();
    await until(16);
    expect(document.body.textContent ?? '').not.toMatch(/Submit the same revision again/);
    // What is known stays: the hand-in could not be confirmed.
    expect(
      screen.getByText(/We could not confirm whether your answers were handed in/),
    ).toBeVisible();
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(1);
  });
});
