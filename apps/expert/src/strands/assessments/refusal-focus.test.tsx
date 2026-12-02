// @vitest-environment jsdom
/*
 * Focus moves once, when a page changes from showing content to showing a refusal, and only if
 * focus was inside that page. A first load that fails, a late reply, a second render, Strict Mode,
 * showing the page again, and a hidden page never move it. It goes to the message, not to Try again.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Activity, StrictMode, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import { acquireQueue, peekQueue } from './attempt-queues';
import { attemptGateKey, gateFor } from './refusal-gate';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  mineStep,
  minePage,
  renderPage,
  resetKit,
  resultView,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

const forbidden = () =>
  new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status: 403 }), {
      error: {
        message: 'no',
        code: -32003,
        data: { code: 'FORBIDDEN', httpStatus: 403, reason: 'wrong_site' },
      },
    }),
  });
const refuse = (key = attemptGateKey(ATTEMPT)) =>
  act(async () => {
    gateFor(currentScope() as never, 'account-1', key).refuse(forbidden());
  });

function Switch({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<'visible' | 'hidden'>('visible');
  return (
    <>
      <button onClick={() => setMode(mode === 'visible' ? 'hidden' : 'visible')}>toggle</button>
      <Activity mode={mode}>{children}</Activity>
    </>
  );
}

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({
      revision: 7,
      savedAt: '2026-12-01T10:42:00.000Z',
      answers: { q1: choices('b') },
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const submit = () => screen.getByRole('button', { name: 'Submit revision 7' });
const inAlert = (element: Element | null) =>
  element !== null && document.querySelector('[role="alert"]')?.contains(element) === true;

describe('Review being refused', () => {
  it('moves focus to the message, not to Try again, when focus was on the page', async () => {
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    submit().focus();
    await refuse();
    await later(0);
    const active = document.activeElement;
    expect(inAlert(active)).toBe(true);
    expect(active?.tagName).not.toBe('BUTTON');
  });

  it('does not move focus when focus was on the document body', async () => {
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(document.activeElement).toBe(document.body);
    await refuse();
    await later(0);
    expect(document.activeElement).toBe(document.body);
  });

  it('does not move focus when focus was somewhere else', async () => {
    renderPage(
      <>
        <button>outside</button>
        <ReviewPage params={{ attemptId: ATTEMPT }} />
      </>,
    );
    await later(0);
    screen.getByRole('button', { name: 'outside' }).focus();
    await refuse();
    await later(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'outside' }));
  });

  it('does not take focus when an ordinary first load fails', async () => {
    delivery.getAttempt.mutate.mockRejectedValue(new Error('offline'));
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  // Focus is moved to `outside` before the second refusal, and that alone stops a second move, so
  // this does not show that `claim` uses the remembered focus only once. It shows that a late
  // refusal leaves focus where the person put it.
  it('leaves focus where the person put it when the page is refused a second time', async () => {
    renderPage(
      <>
        <button>outside</button>
        <ReviewPage params={{ attemptId: ATTEMPT }} />
      </>,
    );
    await later(0);
    submit().focus();
    await refuse();
    await later(0);
    expect(inAlert(document.activeElement)).toBe(true);
    screen.getByRole('button', { name: 'outside' }).focus();
    await refuse();
    await later(5_000);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'outside' }));
  });

  // Same limit as the test above: focus is already on `outside` when the later effects run.
  it('moves focus to the message under Strict Mode, and later renders leave it alone', async () => {
    renderPage(
      <StrictMode>
        <button>outside</button>
        <ReviewPage params={{ attemptId: ATTEMPT }} />
      </StrictMode>,
    );
    await later(0);
    submit().focus();
    await refuse();
    await later(0);
    expect(inAlert(document.activeElement)).toBe(true);
    screen.getByRole('button', { name: 'outside' }).focus();
    await later(5_000);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'outside' }));
  });

  it('does not move focus again when the page is hidden and shown', async () => {
    renderPage(
      <Switch>
        <ReviewPage params={{ attemptId: ATTEMPT }} />
      </Switch>,
    );
    await later(0);
    submit().focus();
    await refuse();
    await later(0);
    expect(inAlert(document.activeElement)).toBe(true);
    screen.getByRole('button', { name: 'toggle' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'toggle' }));
  });

  // Focus is on the toggle here, which already blocks a move, so this does not show N5's cleanup.
  // The test for that is the one in "a page that was hidden with focus inside it ... (N5)".
  it('does not take focus from what the person is using when a hidden page is shown refused', async () => {
    renderPage(
      <Switch>
        <ReviewPage params={{ attemptId: ATTEMPT }} />
      </Switch>,
    );
    await later(0);
    submit().focus();
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    screen.getByRole('button', { name: 'toggle' }).focus();
    await refuse();
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'toggle' }));
  });
});

// These tests passed without the cleanup in `usePageFocus`, in jsdom. They are not proof that it is
// needed. N5 needs a check in a real browser, where hidden pages and focus behave differently.
describe('a page that was hidden with focus inside it, then refused while focus is on the body (N5)', () => {
  async function run(strict: boolean) {
    const page = (
      <Switch>
        <ReviewPage params={{ attemptId: ATTEMPT }} />
      </Switch>
    );
    renderPage(strict ? <StrictMode>{page}</StrictMode> : page);
    await later(0);
    submit().focus();
    expect(document.activeElement).toBe(submit());
    // Hiding takes the page's refs away while focus is still inside it.
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    await refuse();
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  }

  it('does not take focus when it is shown', () => run(false));
  it('does not take focus when it is shown, under Strict Mode', () => run(true));

  it('still moves focus once when an active page is refused with focus inside', async () => {
    renderPage(
      <StrictMode>
        <ReviewPage params={{ attemptId: ATTEMPT }} />
      </StrictMode>,
    );
    await later(0);
    submit().focus();
    await refuse();
    await later(0);
    expect(inAlert(document.activeElement)).toBe(true);
  });
});

describe('Result being refused', () => {
  const result = () => resultView({ next: 'nobody' }, { state: 'passed' });

  it('moves focus to the message when focus was inside the page', async () => {
    delivery.getResult.mutate.mockResolvedValue(result());
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    screen.getByRole('link', { name: 'My assessments' }).focus();
    expect(document.activeElement?.tagName).toBe('A');
    await refuse();
    await later(0);
    const active = document.activeElement;
    expect(inAlert(active)).toBe(true);
    expect(active?.tagName).not.toBe('BUTTON');
  });

  it('does not move focus that was outside the page', async () => {
    delivery.getResult.mutate.mockResolvedValue(result());
    renderPage(
      <>
        <button>outside</button>
        <ResultPage params={{ attemptId: ATTEMPT }} />
      </>,
    );
    await later(0);
    screen.getByRole('button', { name: 'outside' }).focus();
    await refuse();
    await later(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'outside' }));
  });
});

describe('an attempt page that is still loading, with its answers held', () => {
  /** What the page's own guard does with a refusal: tell the gate, and empty the queue. */
  const refuseAndWipe = () =>
    act(async () => {
      gateFor(currentScope() as never, 'account-1', attemptGateKey(ATTEMPT)).refuse(forbidden());
      peekQueue(currentScope() as never, 'account-1', ATTEMPT)?.queue.wipe();
    });

  function hold() {
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      attemptView() as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    delivery.saveAnswers.mutate.mockReturnValue(new Promise(() => undefined));
    acquired.entry.attach(() => undefined)();
    acquired.entry.queue.edit('q1', choices('a'));
    delivery.getAttempt.mutate.mockReturnValue(new Promise(() => undefined));
  }

  it('moves focus once to the refusal, and none of its private content stays', async () => {
    hold();
    renderPage(
      <>
        <button>outside</button>
        <AttemptPage params={{ attemptId: ATTEMPT }} />
      </>,
    );
    await later(0);
    screen.getByRole('radio', { name: 'Red' }).focus();
    await refuseAndWipe();
    await later(0);
    expect(inAlert(document.activeElement)).toBe(true);
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.queryByText('Pick one colour')).not.toBeInTheDocument();
    // Once: a second refusal does not take focus from where the person put it.
    screen.getByRole('button', { name: 'outside' }).focus();
    await refuseAndWipe();
    await later(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'outside' }));
  });
});

describe('My assessments being refused', () => {
  it('moves focus to the message when focus was on the page', async () => {
    delivery.listMine.query.mockResolvedValue(minePage({ steps: [mineStep(ATTEMPT)] }));
    renderPage(<Assessments />);
    await later(0);
    screen.getAllByRole('link')[0]?.focus();
    expect(document.activeElement?.tagName).toBe('A');
    await refuse('mine');
    await later(0);
    const active = document.activeElement;
    expect(inAlert(active)).toBe(true);
    expect(active?.tagName).not.toBe('BUTTON');
  });

  it('does not move focus when focus was on the body, or when the first load fails', async () => {
    delivery.listMine.query.mockRejectedValue(new Error('offline'));
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  it('does not move focus when it was on the body and the page is refused after it loaded', async () => {
    delivery.listMine.query.mockResolvedValue(minePage({ steps: [mineStep(ATTEMPT)] }));
    renderPage(<Assessments />);
    await later(0);
    expect(document.activeElement).toBe(document.body);
    await refuse('mine');
    await later(0);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  describe('Load more (N6)', () => {
    const withMore = () =>
      delivery.listMine.query.mockResolvedValueOnce(
        minePage({ steps: [mineStep(ATTEMPT)], nextCursor: 'next' }),
      );

    it('moves focus to the message when Load more has focus and the page is refused', async () => {
      withMore();
      renderPage(<Assessments />);
      await later(0);
      screen.getByRole('button', { name: 'Load more' }).focus();
      await refuse('mine');
      await later(0);
      expect(inAlert(document.activeElement)).toBe(true);
    });

    it('keeps focus on Load more while it loads, and a repeated click sends nothing more', async () => {
      withMore();
      renderPage(<Assessments />);
      await later(0);
      delivery.listMine.query.mockReturnValueOnce(new Promise(() => undefined));
      const button = screen.getByRole('button', { name: 'Load more' });
      button.focus();
      fireEvent.click(button);
      await later(0);
      expect(delivery.listMine.query).toHaveBeenCalledTimes(2);
      // Off, but not `disabled`: a disabled button would drop keyboard focus.
      expect(screen.getByRole('button', { name: 'Load more' })).not.toBeDisabled();
      expect(screen.getByRole('button', { name: 'Load more' })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Load more' }));
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      await later(0);
      expect(delivery.listMine.query).toHaveBeenCalledTimes(2);
    });
  });
});
