// @vitest-environment jsdom
/*
 * P9, the normal journey: the expert hands in on Review, the reply is slow, they press Back to
 * the attempt page, and then the reply comes. The attempt page must stop taking answers straight
 * away (not when its own load happens to come back), and an older-looking `open` from a slow load
 * must not bring it back. Real pages, no direct calls to the queue; both orders of the two replies.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AttemptPage from './attempt.page';
import ReviewPage from './review.page';
import { ATTEMPT, attemptView, choices, progress, renderPage, resetKit, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();

function held<T>() {
  let release: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => (release = resolve));
  return { promise, release };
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

const open = () =>
  attemptView({
    revision: 7,
    savedAt: at(0),
    answers: { q1: choices('b') },
    serverNow: at(0),
  });

/** Opens the attempt, goes to Review, hands in (reply held), and comes Back with a slow load. */
async function slowSubmitThenBack() {
  delivery.getAttempt.mutate.mockResolvedValue(open());
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  cleanup();
  renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  const reply = held<unknown>();
  delivery.submit.mutate.mockReturnValue(reply.promise as never);
  await act(async () => screen.getByRole('button', { name: 'Submit revision 7' }).click());
  await act(async () => screen.getByRole('button', { name: 'Hand in' }).click());
  await later(0);
  // Back: the Review page goes, the attempt page comes with its new load still on its way.
  cleanup();
  const load = held<unknown>();
  delivery.getAttempt.mutate.mockImplementation(() => load.promise as never);
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  // The held answers are on the page, and it takes answers.
  expect(screen.getByRole('radio', { name: 'Blue' })).toBeEnabled();
  return { reply, load };
}

const handedIn = () => ({
  outcome: 'submitted',
  attempt: progress({
    state: 'waiting',
    endReason: 'handed_in',
    revision: 8,
    savedAt: at(5),
    answers: { q1: choices('b') },
    serverNow: at(5),
  }),
});

describe('a permanent ending already known, in a reply that looked older', () => {
  it('a page that opens (slow load) is ended before it can take answers', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(open());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    cleanup();
    // A Result or Review request sees the ending, in a reply that looks older than the queue's.
    const { peekQueue } = await import('./attempt-queues');
    const { currentScope } = await import('./test-kit');
    peekQueue(currentScope() as never, 'account-1', ATTEMPT)!.observe(
      progress({
        state: 'waiting',
        endReason: 'handed_in',
        revision: 3,
        serverNow: at(0),
      }) as never,
    );
    delivery.getAttempt.mutate.mockImplementation(() => new Promise(() => undefined) as never);
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(/This attempt has ended/)).toBeVisible();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });
});

describe('a slow Submit, then Back to the attempt page', () => {
  it('the hand-in reply comes first: the attempt page stops taking answers at once', async () => {
    const { reply, load } = await slowSubmitThenBack();
    await act(async () => reply.release(handedIn()));
    await later(0);
    expect(screen.getByText(/This attempt has ended/)).toBeVisible();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    // Its own load then comes back with an older-looking `open`: nothing comes back.
    await act(async () => load.release(open()));
    await later(0);
    expect(screen.getByText(/This attempt has ended/)).toBeVisible();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });

  it('the page load comes first (still open), then the hand-in reply: it stops at once', async () => {
    const { reply, load } = await slowSubmitThenBack();
    await act(async () => load.release(open()));
    await later(0);
    expect(screen.getByRole('radio', { name: 'Blue' })).toBeEnabled();
    await act(async () => reply.release(handedIn()));
    await later(0);
    expect(screen.getByText(/This attempt has ended/)).toBeVisible();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });
});
