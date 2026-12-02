// @vitest-environment jsdom
/*
 * While a save is uncertain the answers may already be saved. The attempt page never says "are not
 * saved" as a fact then: it says "may not be saved yet". "Not saved yet" on a question or in the
 * save status is a state, not a claim about the server, and stays.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { peekQueue } from './attempt-queues';
import ReviewPage from './review.page';
import { ATTEMPT, attemptView, currentScope, renderPage, resetKit, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const AS_FACT = /answers are not saved|Anything that was not saved is gone/;

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.getAttempt.mutate.mockResolvedValue(attemptView());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});

async function typeRed() {
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
  fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
  await later(0);
}

describe('while a save is uncertain', () => {
  it('says "may not be saved yet" when the server has not replied and it is trying again', async () => {
    save.mockRejectedValue(new Error('offline'));
    await typeRed();
    expect(
      screen.getAllByText(/Your latest answers may not be saved yet\. The server/).length,
    ).toBeGreaterThan(0);
    expect(document.body).not.toHaveTextContent(AS_FACT);
  });

  it('says it after the page has given up', async () => {
    save.mockRejectedValue(new Error('offline'));
    await typeRed();
    await later(900_000);
    expect(
      screen.getAllByText(
        /We stopped trying automatically\. Your latest answers may not be saved yet/,
      ).length,
    ).toBeGreaterThan(0);
    expect(document.body).not.toHaveTextContent(AS_FACT);
  });

  it('says it when the person is offline', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    save.mockRejectedValue(new Error('offline'));
    await typeRed();
    expect(
      screen.getAllByText(/You are offline\. Your latest answers may not be saved yet/).length,
    ).toBeGreaterThan(0);
    expect(document.body).not.toHaveTextContent(AS_FACT);
  });

  it('says it when going to Review is blocked', async () => {
    save.mockRejectedValue(new Error('offline'));
    await typeRed();
    fireEvent.click(screen.getByRole('button', { name: /review/i }));
    await later(0);
    expect(
      screen.getAllByText(/Your latest answers may not be saved yet, so you cannot review them/)
        .length,
    ).toBeGreaterThan(0);
  });
});

describe('after this tab cleared its answers', () => {
  // The queue is wiped directly, with no refusal, so this shows the text of the wiped panel, not a
  // refused page.
  it('says what this tab did, and that unconfirmed answers may not be saved (wiped panel)', async () => {
    save.mockReturnValue(new Promise(() => undefined));
    await typeRed();
    await act(async () => peekQueue(currentScope() as never, 'account-1', ATTEMPT)?.queue.wipe());
    await later(0);
    const message = screen.getByText(/Your answers on this page were cleared/);
    expect(message).toHaveTextContent(/may not be saved/);
    expect(message).not.toHaveTextContent(/is gone/);
    // It says "cleared" once, not twice.
    expect(message.textContent?.match(/cleared/g)).toHaveLength(1);
    expect(message).toHaveTextContent('Any that were not confirmed as saved may not be saved.');
  });
});

describe('Review after a lost reply and then a final error', () => {
  const finalError = () =>
    new TRPCClientError('no', {
      cause: new HttpFailure(new Response(null, { status: 400 }), {
        error: {
          message: 'no',
          code: -32600,
          data: { code: 'BAD_REQUEST', httpStatus: 400, reason: 'invalid_input' },
        },
      }),
    });

  it('does not say the answers could not be saved, because an earlier reply may have been lost', async () => {
    // The first send is lost. The retry, one second later, gets a final answer.
    save.mockRejectedValueOnce(new Error('offline')).mockRejectedValue(finalError());
    await typeRed();
    await later(1_500);
    fireEvent.click(screen.getByRole('button', { name: /review/i }));
    await later(0);
    // Checked first: the old wording must not be on the page, anywhere.
    expect(document.body).not.toHaveTextContent(/Your answers could not be saved/);
    expect(document.body).not.toHaveTextContent(/are not saved|could not be saved/);
    expect(
      screen.getAllByText(/We could not confirm that your latest answers were saved\./).length,
    ).toBeGreaterThan(0);
  });
});

describe('what Review says about answers it cannot show', () => {
  it('does not state it as a fact when answers typed earlier may not be saved', async () => {
    save.mockRejectedValue(new Error('offline'));
    await typeRed();
    await later(900_000);
    cleanup();
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(document.body).not.toHaveTextContent(/answers that are not saved yet/);
    expect(document.body).toHaveTextContent(
      /You have answers that may not be saved yet, so the list below may be older than your latest answers/,
    );
  });
});
