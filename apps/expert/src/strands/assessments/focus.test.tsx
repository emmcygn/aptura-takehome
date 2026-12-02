// @vitest-environment jsdom
/*
 * Keyboard focus. When a page is refused while focus was on it, focus goes to the refusal. When
 * focus was somewhere else, or the page is hidden, nothing takes it. Resolving a conflict moves
 * focus on to the next one, or to the question. A button that is only temporarily off stays focused.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Activity, StrictMode, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { peekQueue } from './attempt-queues';
import { attemptGateKey, gateFor } from './refusal-gate';
import ReviewPage from './review.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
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
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const never = () => new Promise<never>(() => undefined);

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
const refuseNow = () =>
  act(async () => {
    // What the page's own guard does with a refusal: tell the gate, and empty the queue.
    gateFor(currentScope() as never, 'account-1', attemptGateKey(ATTEMPT)).refuse(forbidden());
    peekQueue(currentScope() as never, 'account-1', ATTEMPT)?.queue.wipe();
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
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const view = () =>
  attemptView({ revision: 4, savedAt: '2026-12-01T10:42:00.000Z', answers: { q1: choices('b') } });

const inRefusal = (element: Element | null) =>
  element !== null && document.querySelector('[role="alert"]')?.contains(element) === true;

describe('a page that is refused', () => {
  it('takes focus when focus was on the page', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(view());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    screen.getByRole('radio', { name: 'Red' }).focus();
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Red' }));
    await refuseNow();
    await later(0);
    expect(inRefusal(document.activeElement)).toBe(true);
  });

  it('leaves focus alone when it was somewhere else', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(view());
    renderPage(
      <>
        <button>outside</button>
        <AttemptPage params={{ attemptId: ATTEMPT }} />
      </>,
    );
    await later(0);
    screen.getByRole('button', { name: 'outside' }).focus();
    await refuseNow();
    await later(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'outside' }));
  });

  it('takes focus exactly where it belongs under Strict Mode', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(view());
    renderPage(
      <StrictMode>
        <AttemptPage params={{ attemptId: ATTEMPT }} />
      </StrictMode>,
    );
    await later(0);
    screen.getByRole('radio', { name: 'Red' }).focus();
    await refuseNow();
    await later(0);
    expect(inRefusal(document.activeElement)).toBe(true);
  });

  // The page is refused while hidden and never shown again here, so this only shows that nothing
  // is focused while it is hidden. What happens when it is shown is tested in `refusal-focus`.
  it('does not take focus while it is hidden, and it is not shown again', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(view());
    renderPage(
      <Switch>
        <AttemptPage params={{ attemptId: ATTEMPT }} />
      </Switch>,
    );
    await later(0);
    screen.getByRole('radio', { name: 'Red' }).focus();
    click('toggle');
    await later(0);
    screen.getByRole('button', { name: 'toggle' }).focus();
    await refuseNow();
    await later(0);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'toggle' }));
    expect(inRefusal(document.activeElement)).toBe(false);
  });
});

describe('resolving conflicts', () => {
  /** Two answers typed, then another tab saved something different for both. */
  async function twoConflicts() {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({ revision: 1, savedAt: '2026-12-01T10:41:00.000Z', answers: {} }),
    );
    let reply: (value: unknown) => void = () => undefined;
    save.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    save.mockReturnValue(never());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Apple' }));
    fireEvent.click(screen.getByRole('button', { name: /^Question 2, / }));
    await later(0);
    await act(async () =>
      reply({
        outcome: 'stale',
        attempt: progress({
          revision: 2,
          savedAt: '2026-12-01T10:42:00.000Z',
          answers: { q1: choices('b'), q2: choices('d') },
        }),
      }),
    );
    await later(0);
  }

  it('moves focus to the next conflict, then to the question when none are left', async () => {
    await twoConflicts();
    const first = screen.getByRole('button', { name: 'Use saved answer for question 1' });
    first.focus();
    fireEvent.click(first);
    await later(0);
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Use saved answer for question 2' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Keep my answer for question 2' }));
    await later(0);
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: /^Question \d of 2$/ }),
    );
  });
});

describe('Submit while it is working', () => {
  it('stays focused and is blocked in code, not removed from the keyboard', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        revision: 7,
        savedAt: '2026-12-01T10:42:00.000Z',
        answers: { q1: choices('b') },
      }),
    );
    delivery.submit.mutate.mockReturnValue(never());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    const submit = screen.getByRole('button', { name: 'Submit revision 7' });
    submit.focus();
    fireEvent.click(submit);
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(0);
    const again = screen.getByRole('button', { name: 'Submit revision 7' });
    expect(again).not.toBeDisabled();
    expect(again).toHaveAttribute('aria-disabled', 'true');
    expect(document.activeElement).toBe(again);
    fireEvent.click(again);
    await later(0);
    expect(delivery.submit.mutate).toHaveBeenCalledTimes(1);
  });
});
