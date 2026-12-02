// @vitest-environment jsdom
/*
 * Extra time. Ops can add time while the expert is working. The attempt page must keep working
 * past the old deadline, and lock at the new one.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AttemptPage from './attempt.page';
import {
  ATTEMPT,
  attemptView,
  choices,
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
const timed = (now: number, due: number) =>
  attemptView({ serverNow: at(now), dueAt: at(due), cutoffAt: at(due + 5) });
const saved = (revision: number) => ({
  outcome: 'saved',
  attempt: progress({
    revision,
    answers: { q1: choices('a') },
    savedAt: '2026-12-01T10:42:00.000Z',
    serverNow: at(0),
    dueAt: at(40),
    cutoffAt: at(45),
  }),
});

beforeEach(() => {
  resetKit();
  // After the cutoff the page asks what counted. Unless a test says otherwise, it is still open.
  delivery.getResult.mutate.mockResolvedValue(resultView({}, { state: 'open', endReason: null }));
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('keeps taking answers past the old deadline when time was added in the 30-second refresh', async () => {
  delivery.getAttempt.mutate.mockResolvedValue(timed(0, 40));
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  // Ops adds a minute. The page finds out in its 30-second check, with nothing saved.
  delivery.getAttempt.mutate.mockResolvedValue(timed(30, 100));
  await later(30_000);
  await later(15_000);
  expect(screen.getByRole('timer')).toHaveTextContent('Time left');
  expect(screen.getByRole('radio', { name: 'Red' })).toBeEnabled();
  save.mockResolvedValue(saved(1));
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
  fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
  await later(0);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0]?.[0]).toMatchObject({ changes: { q1: choices('a') } });
});

it('locks at the new deadline, not the old one', async () => {
  delivery.getAttempt.mutate.mockResolvedValue(timed(0, 40));
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  delivery.getAttempt.mutate.mockResolvedValue(timed(30, 100));
  await later(30_000);
  await later(60_000);
  expect(screen.getByRole('radio', { name: 'Red' })).toBeEnabled();
  await later(15_000);
  expect(screen.getByRole('radio', { name: 'Red' })).toBeDisabled();
});

it('takes answers again when time is added after the page locked', async () => {
  delivery.getAttempt.mutate.mockResolvedValue(timed(0, 10));
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  await later(11_000);
  expect(screen.getByRole('radio', { name: 'Red' })).toBeDisabled();
  // The check after the deadline hears that ops added time.
  delivery.getResult.mutate.mockResolvedValue(
    resultView(
      {},
      { state: 'open', endReason: null, serverNow: at(14), dueAt: at(100), cutoffAt: at(105) },
    ),
  );
  await later(4_000);
  await later(2_000);
  expect(screen.getByRole('radio', { name: 'Red' })).toBeEnabled();
});
