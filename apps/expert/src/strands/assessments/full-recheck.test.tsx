// @vitest-environment jsdom
/*
 * The limit of five queues is checked again when a page starts using a queue, because other queues
 * can have filled the room between the page rendering and the page being shown. If there is no
 * room, the new queue is closed before any edits, nothing unsafe is removed, and the page says so.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as Queues from './attempt-queues';
import type { QueueEntry } from './attempt-queues';
import AttemptPage from './attempt.page';
import { ATTEMPT, attemptView, choices, currentScope, renderPage, resetKit, rpc } from './test-kit';

const hook = vi.hoisted(() => ({
  fill: null as null | (() => void),
  // The entry the page made for the attempt, so a test can look at it after the page shows its message.
  last: null as null | {
    queue: { getSnapshot: () => { stopped: boolean }; edit: (...a: never[]) => boolean };
  },
}));

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());
vi.mock('./attempt-queues', async (importOriginal) => {
  const real = await importOriginal<typeof Queues>();
  return {
    ...real,
    // Between the page rendering and the page attaching, other queues fill the room.
    acquireQueue: (...args: Parameters<typeof real.acquireQueue>) => {
      const result = real.acquireQueue(...args);
      if ('entry' in result && args[0].attemptId === '01936f3e-7b1a-7c3d-8e4f-0123456789ab') {
        hook.last = result.entry as never;
        const attach = result.entry.attach;
        result.entry.attach = (handler) => {
          hook.fill?.();
          hook.fill = null;
          return attach(handler);
        };
      }
      return result;
    },
  };
});

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  hook.fill = null;
  hook.last = null;
  cleanup();
  vi.useRealTimers();
});

it('shows the full message, and closes the new queue before any edit, when room ran out meanwhile', async () => {
  const real = await vi.importActual<typeof Queues>('./attempt-queues');
  const others: QueueEntry[] = [];
  hook.fill = () => {
    for (let index = 1; index <= 5; index += 1) {
      const result = real.acquireQueue(
        {
          scope: currentScope() as never,
          accountId: 'account-1',
          attemptId: `filler-${index}`,
          delivery,
        },
        attemptView() as never,
      );
      if ('refused' in result) throw new Error('could not fill');
      result.entry.attach(() => undefined)();
      result.entry.queue.edit('q1', choices('a'));
      others.push(result.entry);
    }
  };
  delivery.getAttempt.mutate.mockResolvedValue(attemptView());
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  // The old wording stated it as a fact. The answers may already be saved.
  expect(screen.queryByText(/answers that are not saved yet/i)).not.toBeInTheDocument();
  expect(
    screen.getByText(/other attempts with answers that may not be saved yet/i),
  ).toBeInTheDocument();
  expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  expect(real.peekQueue(currentScope() as never, 'account-1', ATTEMPT)).toBeUndefined();
  // The new queue is closed before any edit: it is stopped, and an edit is refused.
  expect(hook.last?.queue.getSnapshot().stopped).toBe(true);
  expect(hook.last?.queue.edit('q1' as never, choices('a') as never)).toBe(false);
  // Nothing unsafe was removed, and there are still five.
  expect(others).toHaveLength(5);
  others.forEach((entry, index) => {
    expect(entry.queue.getSnapshot().stopped).toBe(false);
    expect(entry.queue.getSnapshot().answers).toEqual({ q1: choices('a') });
    expect(real.peekQueue(currentScope() as never, 'account-1', `filler-${index + 1}`)).toBe(entry);
  });
});

it('says the person was signed out, and shows no answers, when the sign-in ends before the queue attaches', async () => {
  // The page has been drawn with its queue. Before the queue is attached, the sign-in ends.
  hook.fill = () => (currentScope() as unknown as { ended: AbortController }).ended.abort();
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ revision: 4, answers: { q1: choices('b') } }),
  );
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  // The gate closes first, so its words replace the whole page, and not only the queue's part.
  expect(screen.getByText('Your session has ended')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/sign-in');
  expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  expect(screen.queryByText('Pick one colour')).not.toBeInTheDocument();
});
