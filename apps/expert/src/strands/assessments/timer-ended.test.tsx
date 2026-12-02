// @vitest-environment jsdom
/*
 * Once a page knows the attempt has ended for good, its timer stops. It no longer counts down,
 * and it neither shows nor announces "Time is up": that could suggest time ended the attempt.
 * This matters while the result page is still opening.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReviewPage from './review.page';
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
import { useCountdown } from './use-countdown';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
const timed = { serverNow: at(0), dueAt: at(40), cutoffAt: at(45) };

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

describe('the countdown', () => {
  it('clears its announcement and stops once the attempt has ended for good', async () => {
    const { result } = renderHook(() => useCountdown(timed));
    await later(41_000);
    expect(result.current.announcement).toBe('Time is up.');
    act(() => result.current.observe(progress({ ...timed, state: 'waiting', serverNow: at(41) })));
    expect(result.current.announcement).toBe('');
    expect(result.current.ended).toBe(true);
  });

  it.each(['open', 'access_ended'])('keeps going after a reply that says %s', async (state) => {
    const { result } = renderHook(() => useCountdown(timed));
    act(() => result.current.observe(progress({ ...timed, state, serverNow: at(1) })));
    expect(result.current.ended).toBe(false);
    await later(41_000);
    expect(result.current.announcement).toBe('Time is up.');
  });
});

describe('Review', () => {
  it('does not show or announce "Time is up" after it knows the attempt was cancelled', async () => {
    delivery.getAttempt.mutate.mockResolvedValueOnce(
      attemptView({ revision: 7, savedAt: at(0), answers: { q1: choices('b') }, ...timed }),
    );
    // Its 30-second check finds the attempt was cancelled. Opening Result is slow.
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        revision: 7,
        savedAt: at(0),
        answers: { q1: choices('b') },
        ...timed,
        serverNow: at(30),
        state: 'cancelled',
        endReason: 'ops_ended',
      }),
    );
    delivery.getResult.mutate.mockReturnValue(new Promise(() => undefined));
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByRole('timer')).toHaveTextContent(/Time left/);
    await later(30_000);
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    });
    await later(20_000);
    expect(screen.queryByRole('timer')).toBeNull();
    expect(document.body).not.toHaveTextContent(/Time is up/);
  });
});
