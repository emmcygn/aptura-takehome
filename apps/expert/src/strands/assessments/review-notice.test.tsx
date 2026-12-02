// @vitest-environment jsdom
/*
 * Review answers waits for every answer to be saved. If it cannot be yet, the attempt page says
 * why. That message is about how saving stood at that moment, so it goes as soon as that is no
 * longer true: the save goes through, or the conflict is settled. While it is still true, it stays.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  navigation,
  progress,
  renderPage,
  resetKit,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const at = (seconds: number) =>
  new Date(Date.parse('2026-12-01T10:00:00.000Z') + seconds * 1_000).toISOString();

const OFFLINE = /may not be saved yet, so you cannot review them/;
const CONFLICT = /Some answers differ from a saved version\. Choose Use saved or Keep mine/;
const FAILED = /We could not confirm that your latest answers were saved/;

const saved = (revision: number, answer = 'a') => ({
  outcome: 'saved',
  attempt: progress({ revision, savedAt: at(revision), answers: { q1: choices(answer) } }),
});
const offline = () => new TypeError('Network unreachable');
function badRequest() {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status: 400 }), {
      error: {
        message: 'no',
        code: -32600,
        data: { code: 'BAD_REQUEST', httpStatus: 400, reason: 'bad_request' },
      },
    }),
  });
}
/** The message from Review, if it is on the page. */
const notice = () =>
  screen
    .queryAllByRole('alert')
    .find((element) => /review|Use saved|confirm/.test(element.textContent ?? '')) ?? null;

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ revision: 4, savedAt: at(0), answers: { q1: choices('b') }, serverNow: at(0) }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Opens the attempt page, chooses Red, and lets the first save go out. */
async function typeRed() {
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
  await later(800);
}

describe("Review's message on the attempt page", () => {
  it('goes when the save it was about goes through', async () => {
    save.mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline());
    await typeRed();
    click('Review answers');
    await later(0);
    expect(notice()).toHaveTextContent(OFFLINE);
    // Still not saved: it stays.
    save.mockReturnValueOnce(new Promise(() => undefined));
    await later(1_000);
    expect(notice()).toHaveTextContent(OFFLINE);
    cleanup();

    resetKit();
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({ revision: 4, savedAt: at(0), answers: { q1: choices('b') }, serverNow: at(0) }),
    );
    save.mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline());
    await typeRed();
    click('Review answers');
    await later(0);
    expect(notice()).toHaveTextContent(OFFLINE);
    save.mockResolvedValueOnce(saved(5));
    await later(1_000);
    expect(screen.getByText(/All answers saved/)).toBeInTheDocument();
    expect(notice()).toBeNull();
    expect(navigation.go).not.toHaveBeenCalled();
  });

  it('goes when the save is tried again and goes through after a final error', async () => {
    save.mockRejectedValueOnce(badRequest());
    await typeRed();
    click('Review answers');
    await later(0);
    expect(notice()).toHaveTextContent(FAILED);
    save.mockResolvedValueOnce(saved(5));
    click('Try saving again');
    await later(0);
    expect(screen.getByText(/All answers saved/)).toBeInTheDocument();
    expect(notice()).toBeNull();
  });

  it('goes when the conflict is settled, and stays until then', async () => {
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    // Question 2: the person picks Apple. Another window had saved Pear for it.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    save.mockResolvedValueOnce({
      outcome: 'stale',
      attempt: progress({
        revision: 5,
        savedAt: at(1),
        answers: { q1: choices('b'), q2: choices('e') },
      }),
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Apple' }));
    await later(800);
    expect(screen.getAllByText(/differ from a saved version/).length).toBeGreaterThan(0);
    click('Review answers');
    await later(0);
    expect(notice()).toHaveTextContent(CONFLICT);
    // Nothing settled yet: it stays.
    await later(5_000);
    expect(notice()).toHaveTextContent(CONFLICT);
    save.mockResolvedValue({
      outcome: 'saved',
      attempt: progress({
        revision: 6,
        savedAt: at(2),
        answers: { q1: choices('b'), q2: choices('c') },
      }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Keep my answer for question 2' }));
    await later(1_000);
    expect(screen.queryByText(/differ from a saved version/)).toBeNull();
    expect(screen.getByText(/All answers saved/)).toBeInTheDocument();
    expect(notice()).toBeNull();
  });
});
