// @vitest-environment jsdom
/*
 * What the attempt page says when saving does not work, before and after the server's cutoff.
 * Before the cutoff another try can still save, so the page offers it. After the cutoff nothing
 * can be saved any more: no save status, announcement, Review message or help text may suggest
 * another try, the save-again button is gone, and the page says what is known about the hand-in.
 * Every mock stops answering after a fixed number of calls, and every run has a fixed number of steps.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AttemptPage from './attempt.page';
import {
  ATTEMPT,
  attemptView,
  navigation,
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
const TIME_UP_SAVED = "Time is up. We can't confirm yet whether this attempt was handed in.";
// Wording that suggests another try can save.
const TRY =
  /Try saving again|Use Try saving again|keep trying|Trying again|try again when you are back/i;

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ revision: 4, serverNow: at(0), dueAt: at(10), cutoffAt: at(15) }),
  );
  // After the cutoff the page asks what counted every two seconds. The attempt is still open.
  delivery.getResult.mutate.mockResolvedValue(
    resultView({}, { state: 'open', revision: 4, serverNow: at(0) }),
  );
  // A save that never gets an answer, and a hard stop on the number of calls.
  save.mockImplementation(() =>
    save.mock.calls.length > 40
      ? new Promise(() => undefined)
      : Promise.reject(new TypeError('Network unreachable')),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function openWithUnsavedAnswer() {
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
  await later(900);
}

describe('before the cutoff', () => {
  it('offers Try saving again and says another try can save', async () => {
    await openWithUnsavedAnswer();
    await later(1_000);
    expect(screen.getByRole('button', { name: 'Try saving again now' })).toBeInTheDocument();
    expect(screen.getAllByText(/Your latest answers may not be saved yet/).length).toBeGreaterThan(
      0,
    );
  });

  it('keeps "We are finishing your last save" between the time limit and the cutoff', async () => {
    await openWithUnsavedAnswer();
    await later(11_000);
    expect(screen.getByText(/We are finishing your last save/)).toBeInTheDocument();
    expect(screen.queryByText(TIME_UP)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try saving again/ })).toBeInTheDocument();
  });
});

describe('after the cutoff, with an answer that may not be saved', () => {
  async function pastCutoff() {
    await openWithUnsavedAnswer();
    await later(20_000);
  }

  it('says the answers may not be saved and that the hand-in is not confirmed, once', async () => {
    await pastCutoff();
    expect(screen.getAllByText(TIME_UP)).toHaveLength(1);
    expect(screen.queryByText(/We are finishing your last save/)).not.toBeInTheDocument();
  });

  it('has no save-again button and nothing that suggests another try', async () => {
    await pastCutoff();
    expect(screen.queryByRole('button', { name: /Try saving again/ })).not.toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(TRY);
  });

  it('keeps the announcement quiet about trying again, and does not move focus', async () => {
    await pastCutoff();
    const spoken = screen
      .getAllByRole('status', { hidden: true })
      .map((status) => status.textContent ?? '')
      .join(' | ');
    expect(spoken).not.toMatch(TRY);
    expect(spoken).not.toMatch(/Saving is working again/);
    expect(document.body).toHaveFocus();
  });

  it('gives the same message when Review cannot save, and never says "we keep trying"', async () => {
    await pastCutoff();
    fireEvent.click(screen.getByRole('button', { name: 'Review answers' }));
    await later(0);
    const alerts = screen.getAllByRole('alert').map((alert) => alert.textContent ?? '');
    expect(alerts.some((text) => text.includes(TIME_UP))).toBe(true);
    expect(alerts.join(' ')).not.toMatch(TRY);
    expect(navigation.go).not.toHaveBeenCalled();
  });

  it('sends no more saves by itself, however long it waits', async () => {
    await pastCutoff();
    const after = save.mock.calls.length;
    await later(600_000);
    expect(save.mock.calls.length).toBe(after);
    expect(save.mock.calls.length).toBeLessThanOrEqual(20);
  });
});

describe('after the cutoff, with everything saved', () => {
  it('says only that the hand-in is not confirmed', async () => {
    save.mockReset();
    save.mockResolvedValue({
      outcome: 'saved',
      attempt: {
        attemptId: ATTEMPT,
        state: 'open',
        endReason: null,
        revision: 5,
        savedAt: '2026-12-01T10:00:05.000Z',
        answers: { q1: { type: 'choices', optionIds: ['a'] } },
        serverNow: at(5),
        dueAt: at(10),
        cutoffAt: at(15),
      },
    });
    await openWithUnsavedAnswer();
    await later(20_000);
    expect(screen.getByText(TIME_UP_SAVED)).toBeInTheDocument();
    expect(screen.queryByText(/may not be saved/)).not.toBeInTheDocument();
  });
});
