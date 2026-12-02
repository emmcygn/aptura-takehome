// @vitest-environment jsdom
/*
 * Handing in is final, so Submit asks first. Nothing is sent until the person confirms, and
 * "Keep checking" leaves the attempt open.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReviewPage from './review.page';
import { ATTEMPT, attemptView, choices, renderPage, resetKit, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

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

async function openReview() {
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({
      revision: 7,
      savedAt: '2026-12-01T10:42:00.000Z',
      answers: { q1: choices('b') },
    }),
  );
  renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
}

describe('the hand-in confirmation', () => {
  it('asks before sending, and sends nothing until the person confirms', async () => {
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
    await later(0);
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(/cannot change them afterwards/i)).toBeVisible();
    expect(delivery.submit.mutate).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hand in' }));
    await later(0);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(1);
  });

  it('keeps the attempt open when the person chooses to keep checking', async () => {
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
    await later(0);
    const dialog = screen.getByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep checking' }));
    await later(0);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(delivery.submit.mutate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Submit revision 7' })).toBeEnabled();
  });
});
