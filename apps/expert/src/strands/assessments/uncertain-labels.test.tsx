// @vitest-environment jsdom
/*
 * While a save's result is unknown (N8), the page does not say as a fact that answers are not saved
 * or do not count. The save status and the labels of the answers that were in that save say "May
 * not be saved yet", and the help text says they may not be saved or count yet. An edit that was
 * never sent still says "Not saved yet". Nothing says "Saved" until the server confirms it.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { ATTEMPT, attemptView, renderPage, resetKit, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const MAYBE = 'May not be saved yet';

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
});

async function open() {
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
}
/** Question 1 is answered Red and sent. */
async function sendRed() {
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
  fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
  await later(0);
}
const label = () => screen.getByText(MAYBE, { exact: true });
/** The old labels, which state a fact about the server, are not on the page. Checked first. */
const noOldLabel = () => {
  expect(screen.queryByText('Not saved yet', { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText('Saving…', { exact: true })).not.toBeInTheDocument();
};
const nav = () => screen.getByRole('button', { name: /^Question 1, / });

describe('while the result of a save is unknown', () => {
  it('a lost reply: the question label, the status and the help text say it may not be saved', async () => {
    save.mockRejectedValue(new Error('offline'));
    await open();
    await sendRed();
    noOldLabel();
    expect(label()).toBeInTheDocument();
    expect(nav()).toHaveAccessibleName(/may not be saved yet/);
    expect(screen.getAllByText(/may not be saved yet/i).length).toBeGreaterThan(0);
    expect(document.body).not.toHaveTextContent(/they do not count/);
    expect(document.body).toHaveTextContent(/may not be saved or count yet/);
    expect(screen.queryByText('Saved', { exact: true })).not.toBeInTheDocument();
  });

  it('a changed answer keeps saying so, because the server may have the one that was sent', async () => {
    save.mockRejectedValue(new Error('offline'));
    await open();
    await sendRed();
    fireEvent.click(screen.getByRole('radio', { name: 'Blue' }));
    await later(0);
    noOldLabel();
    expect(label()).toBeInTheDocument();
    expect(screen.queryByText('Not saved yet', { exact: true })).not.toBeInTheDocument();
  });

  it('while the save is being retried', async () => {
    save.mockRejectedValueOnce(new Error('offline')).mockReturnValue(new Promise(() => undefined));
    await open();
    await sendRed();
    await later(1_500);
    expect(save).toHaveBeenCalledTimes(2);
    noOldLabel();
    expect(label()).toBeInTheDocument();
    expect(screen.queryByText('Saving…', { exact: true })).not.toBeInTheDocument();
  });

  it('after the page has given up', async () => {
    save.mockRejectedValue(new Error('offline'));
    await open();
    await sendRed();
    await later(900_000);
    noOldLabel();
    expect(label()).toBeInTheDocument();
    expect(screen.getAllByText(/We stopped trying automatically/).length).toBeGreaterThan(0);
  });

  it('after a final error that follows a lost reply', async () => {
    save.mockRejectedValueOnce(new Error('offline')).mockRejectedValue(finalError());
    await open();
    await sendRed();
    await later(1_500);
    noOldLabel();
    expect(label()).toBeInTheDocument();
    expect(screen.getAllByText(/Saving has stopped\./).length).toBeGreaterThan(0);
    expect(document.body).toHaveTextContent(/Your latest answers may not be saved yet/);
    expect(document.body).not.toHaveTextContent(/they do not count/);
  });
});

describe('an edit that was never sent', () => {
  it('still says "Not saved yet", and nothing says Saved', async () => {
    save.mockReturnValue(new Promise(() => undefined));
    await open();
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    expect(screen.getAllByText('Not saved yet', { exact: true }).length).toBeGreaterThan(0);
    expect(screen.queryByText(MAYBE, { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText('Saved', { exact: true })).not.toBeInTheDocument();
    expect(document.body).toHaveTextContent(/If an answer isn't marked Saved, it may not count\./);
  });
});
