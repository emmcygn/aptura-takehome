// @vitest-environment jsdom
/*
 * The "may still go through" message follows the hand-in store as it changes, on any open page. It
 * goes when the request is answered, stays while another is not, is not shown on a refused page,
 * and each tab (sign-in scope) keeps its own. What the person is told at the deadline is checked
 * here too: never "not handed in" while a hand-in may still go through.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Activity, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { acquireQueue } from './attempt-queues';
import { beginHandIn, handInMaybe } from './hand-in';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  progress,
  renderPage,
  resetKit,
  resultView,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const MAYBE = /hand-in you sent .* may still go through/i;
const NOT_HANDED_IN = /were not handed in/i;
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

const saved = (over: Parameters<typeof attemptView>[0] = {}) =>
  attemptView({
    revision: 7,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
    ...over,
  });
const open = () => resultView({}, { state: 'open', endReason: null, revision: 7 });
const handedIn = () => ({
  outcome: 'submitted',
  attempt: progress({ state: 'waiting', endReason: 'handed_in', revision: 7 }),
});

/** Submit is clicked on Review and its reply has not come when the person leaves. */
async function leaveWhileRunning() {
  delivery.getAttempt.mutate.mockResolvedValue(saved());
  renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  const reply = held<unknown>();
  delivery.submit.mutate.mockReturnValueOnce(reply.promise);
  click('Submit revision 7');
  click('Hand in');
  await later(0);
  cleanup();
  return reply;
}

describe('the message follows the store', () => {
  it('goes from the attempt page when the request gets its result', async () => {
    const reply = await leaveWhileRunning();
    delivery.getAttempt.mutate.mockResolvedValue(saved());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(MAYBE)).toBeInTheDocument();
    await act(async () => reply.release(handedIn()));
    await later(0);
    expect(screen.queryByText(MAYBE)).not.toBeInTheDocument();
  });

  it('goes from an open Result page when the hand-in is accepted, and so does "still open"', async () => {
    const reply = await leaveWhileRunning();
    delivery.getResult.mutate.mockResolvedValue(open());
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(MAYBE)).toBeInTheDocument();
    expect(screen.getByText('This attempt is still open')).toBeInTheDocument();
    await act(async () => reply.release(handedIn()));
    await later(0);
    expect(screen.queryByText(MAYBE)).not.toBeInTheDocument();
    // Its one new read also says open, because it is from before the hand-in. It is not believed.
    expect(delivery.getResult.mutate).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Your hand-in was accepted. Check the result.')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/still open|can still answer|Continue answering/);
  });

  it('is shown on an attempt page that is still waiting for its load, with its answers held', async () => {
    await leaveWhileRunning();
    // Answers typed earlier are still held in memory, so the page shows them while it loads.
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      saved() as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    acquired.entry.attach(() => undefined)();
    delivery.getAttempt.mutate.mockReturnValue(new Promise(() => undefined));
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByRole('radio', { name: 'Red' })).toBeInTheDocument();
    expect(screen.getByText(MAYBE)).toBeInTheDocument();
  });

  it.each([
    ['stays when the other is only answered', 'stale', true],
    ['goes when the other is accepted, because the attempt has ended', 'submitted', false],
  ])('with two requests uncertain, %s', async (_name, outcome, stays) => {
    delivery.getAttempt.mutate.mockResolvedValue(saved());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    delivery.submit.mutate.mockReturnValueOnce(new Promise(() => undefined));
    click('Submit revision 7');
    click('Hand in');
    await later(15_000);
    const second = held<unknown>();
    delivery.submit.mutate.mockReturnValueOnce(second.promise);
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    cleanup();
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(MAYBE)).toBeInTheDocument();
    await act(async () =>
      second.release(
        outcome === 'submitted'
          ? handedIn()
          : { outcome, attempt: progress({ revision: 8, answers: { q1: choices('a') } }) },
      ),
    );
    await later(0);
    if (stays) expect(screen.getByText(MAYBE)).toBeInTheDocument();
    else {
      expect(screen.queryByText(MAYBE)).not.toBeInTheDocument();
      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    }
  });

  // Checked after effects have run, not on the first frame the page is shown.
  it('is up to date, after effects, when a hidden page is shown again', async () => {
    function Switch({ children }: { children: ReactNode }) {
      const [mode, setMode] = useState<'visible' | 'hidden'>('visible');
      return (
        <>
          <button onClick={() => setMode(mode === 'visible' ? 'hidden' : 'visible')}>toggle</button>
          <Activity mode={mode}>{children}</Activity>
        </>
      );
    }
    const reply = await leaveWhileRunning();
    delivery.getAttempt.mutate.mockResolvedValue(saved());
    renderPage(
      <Switch>
        <AttemptPage params={{ attemptId: ATTEMPT }} />
      </Switch>,
    );
    await later(0);
    expect(screen.getByText(MAYBE)).toBeInTheDocument();
    click('toggle');
    await later(0);
    await act(async () => reply.release(handedIn()));
    click('toggle');
    await later(0);
    expect(screen.queryByText(MAYBE)).not.toBeInTheDocument();
  });

  it('is not shown on a refused page, which uses the refusal note instead', async () => {
    const reply = await leaveWhileRunning();
    void reply;
    delivery.getAttempt.mutate.mockRejectedValue(
      new TRPCClientError('no', {
        cause: new HttpFailure(new Response(null, { status: 403 }), {
          error: {
            message: 'no',
            code: -32003,
            data: { code: 'FORBIDDEN', httpStatus: 403, reason: 'wrong_site' },
          },
        }),
      }),
    );
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(MAYBE)).not.toBeInTheDocument();
  });
});

describe('each tab keeps its own count', () => {
  it('two sign-in scopes do not affect each other', () => {
    const one = { gone: new AbortController().signal } as never;
    const two = { gone: new AbortController().signal } as never;
    const sent = beginHandIn(one, 'a', ATTEMPT);
    expect(handInMaybe(one, 'a', ATTEMPT)).toBe(true);
    expect(handInMaybe(two, 'a', ATTEMPT)).toBe(false);
    const other = beginHandIn(two, 'a', ATTEMPT);
    sent.answered();
    expect(handInMaybe(one, 'a', ATTEMPT)).toBe(false);
    expect(handInMaybe(two, 'a', ATTEMPT)).toBe(true);
    other.answered();
    expect(handInMaybe(two, 'a', ATTEMPT)).toBe(false);
  });

  it('keeps two accounts apart in one sign-in', () => {
    const scope = { gone: new AbortController().signal } as never;
    beginHandIn(scope, 'a', ATTEMPT);
    expect(handInMaybe(scope, 'a', ATTEMPT)).toBe(true);
    expect(handInMaybe(scope, 'b', ATTEMPT)).toBe(false);
  });

  it('does not count a hand-in sent on a sign-in that has ended', () => {
    const ended = new AbortController();
    ended.abort();
    const gone = { gone: ended.signal } as never;
    beginHandIn(gone, 'a', ATTEMPT);
    expect(handInMaybe(gone, 'a', ATTEMPT)).toBe(false);
  });

  it('keeps the second hand-in uncertain when the first one is answered twice', () => {
    const scope = { gone: new AbortController().signal } as never;
    const first = beginHandIn(scope, 'a', ATTEMPT);
    beginHandIn(scope, 'a', ATTEMPT);
    first.answered();
    first.answered();
    expect(handInMaybe(scope, 'a', ATTEMPT)).toBe(true);
  });
});

describe('at the deadline, with a hand-in that may have gone through', () => {
  const timed = () => saved({ serverNow: at(0), dueAt: at(20), cutoffAt: at(25) });

  it('Review and Result say what is known, and never "not handed in"', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(timed());
    delivery.getResult.mutate.mockResolvedValue(open());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    delivery.submit.mutate.mockReturnValueOnce(new Promise(() => undefined));
    click('Submit revision 7');
    click('Hand in');
    await later(30_000);
    expect(document.body).not.toHaveTextContent(NOT_HANDED_IN);
    expect(screen.getAllByText(/Time is up/).length).toBeGreaterThan(0);
    cleanup();
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(document.body).not.toHaveTextContent(NOT_HANDED_IN);
    expect(screen.getByText(MAYBE)).toBeInTheDocument();
  });
});
