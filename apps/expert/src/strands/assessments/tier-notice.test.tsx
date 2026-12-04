// @vitest-environment jsdom
/*
 * Compliance C4: experts are told that tiers exist, that a person can check them and how to ask
 * for a review. They are never shown a tier name.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Assessments from './assessments.page';
import ResultPage from './result.page';
import { ATTEMPT, mineAttempt, minePage, renderPage, resetKit, resultView, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

/** Every tier name ops sees (`packages/domain/src/quality.ts`), and the codes behind them. */
const TIER_NAMES =
  /re-?staff priority|restaff_priority|\beligible\b|needs[ _]review|provisional|do[ _]not[ _]re-?staff/i;

beforeEach(resetKit);
afterEach(cleanup);

it('says tiers exist, that a person checks them, and how to ask for a review', async () => {
  rpc.assessments.delivery.listMine.query.mockResolvedValue(minePage());
  renderPage(<Assessments />);
  const notice = await screen.findByTestId('tier-notice');
  expect(notice).toHaveTextContent(/group experts, which decides who we offer new work to first/);
  expect(notice).toHaveTextContent(/a person on the team can check and change it/);
  expect(notice).toHaveTextContent(/human-review requests are not connected in this demo/i);
  expect(notice.querySelector('a')).not.toBeInTheDocument();
  expect(notice).toHaveTextContent('demo placeholder; not monitored');
});

it('never shows a tier name on the assessments list', async () => {
  rpc.assessments.delivery.listMine.query.mockResolvedValue(
    minePage({ attempts: [{ ...mineAttempt(ATTEMPT), state: 'not_passed' }] }),
  );
  renderPage(<Assessments />);
  await screen.findByTestId('tier-notice');
  expect(document.body.textContent).not.toMatch(TIER_NAMES);
});

it('never shows a tier name on a result, held or decided', async () => {
  for (const [view, attempt] of [
    [{ next: 'ops', heldForReview: true }, { state: 'waiting' }],
    [
      { passed: false, next: 'nobody', heldForReview: true, marks: { percent: 40, passMark: 70 } },
      { state: 'not_passed' },
    ],
  ] as const) {
    rpc.assessments.delivery.getResult.mutate.mockResolvedValue(resultView(view, attempt));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(document.body.textContent).not.toMatch(TIER_NAMES);
    cleanup();
    vi.useRealTimers();
  }
});
