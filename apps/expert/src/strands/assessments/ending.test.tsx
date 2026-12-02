// @vitest-environment jsdom
/*
 * An attempt that ended is not an attempt whose answers were cleared. The page says it ended and
 * links to the result, which works even if moving there is slow or fails. It never promises that
 * unsaved answers counted.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { Activity, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AttemptPage from './attempt.page';
import { peekQueue } from './attempt-queues';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  navigation,
  progress,
  renderPage,
  resetKit,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const save = rpc.assessments.delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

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

const ended = (outcome: 'closed' | 'access_ended', over: Parameters<typeof progress>[0]) => ({
  outcome,
  attempt: progress({ revision: 3, savedAt: '2026-12-01T10:42:00.000Z', ...over }),
});

async function openAndSend(wrap: (page: ReactNode) => ReactNode = (page) => page) {
  rpc.assessments.delivery.getAttempt.mutate.mockResolvedValue(attemptView());
  let reply: (value: unknown) => void = () => undefined;
  save.mockReturnValue(
    new Promise((resolve) => {
      reply = resolve;
    }),
  );
  renderPage(wrap(<AttemptPage params={{ attemptId: ATTEMPT }} />) as never);
  await later(0);
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
  fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
  await later(0);
  return reply;
}

describe('an attempt that ends while its page is open', () => {
  it.each([
    ['a hand-in', 'closed', { state: 'waiting', endReason: 'handed_in' }],
    ['the time limit', 'closed', { state: 'no_result', endReason: 'time_limit' }],
    ['access ending', 'access_ended', { state: 'access_ended', endReason: 'access_ended' }],
  ] as const)(
    'after %s says it ended, links to the result, and does not say answers were cleared',
    async (_name, outcome, over) => {
      const reply = await openAndSend();
      // Moving to the result page is held up: the navigation mock does nothing.
      await act(async () => reply(ended(outcome, over)));
      await later(0);
      expect(screen.queryByText(/were cleared/)).not.toBeInTheDocument();
      expect(screen.getByText(/This attempt has ended/)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /result/i })).toHaveAttribute(
        'href',
        `/assessments/${ATTEMPT}/result`,
      );
      // It does not promise that what was typed counted.
      expect(screen.queryByText(/counted/i)).not.toHaveTextContent(/your answers counted/i);
      expect(navigation.go).toHaveBeenCalledWith({
        to: `/assessments/${ATTEMPT}/result`,
        replace: true,
      });
    },
  );
});

describe('a closed queue that is removed while its page is hidden', () => {
  it('shows that the attempt ended when the page is shown again, not that answers were cleared', async () => {
    const reply = await openAndSend((page) => <Switch>{page}</Switch>);
    click('toggle');
    await later(0);
    await act(async () => reply(ended('closed', { state: 'waiting', endReason: 'handed_in' })));
    // Room is needed for another attempt, and this one has ended.
    peekQueue(currentScope() as never, 'account-1', ATTEMPT)?.remove();
    click('toggle');
    await later(0);
    expect(screen.queryByText(/were cleared/)).not.toBeInTheDocument();
    expect(screen.getByText(/This attempt has ended/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /result/i })).toHaveAttribute(
      'href',
      `/assessments/${ATTEMPT}/result`,
    );
  });
});

describe('answers cleared because the sign-in ended', () => {
  it('say that the session ended, not that the attempt did', async () => {
    await openAndSend();
    currentScope().ended.abort();
    await later(0);
    // The closed gate replaces the whole page. In the app, the shell then shows sign-in.
    expect(screen.getByText('Your session has ended')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/Protocol quiz|Pick one colour/);
    expect(screen.queryByText(/This attempt has ended/)).not.toBeInTheDocument();
    expect(choices('a')).toBeDefined();
  });
});
