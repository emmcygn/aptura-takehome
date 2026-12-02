// @vitest-environment jsdom
/*
 * Two Submit requests for one attempt (N2), and replies that come too late for the page (N11).
 * "Your answers were not handed in." is said only for a refusal when no other Submit for the same
 * sign-in, account and attempt is unanswered or was accepted. A server's answer ends a request's
 * count even if the reply is too late to use, and none of that reply is used by the page. A
 * cancelled request, a timeout and a connection failure stay unknown.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { attemptGateKey, gateFor } from './refusal-gate';
import ReviewPage from './review.page';
import { beginHandIn, handInMaybe, handInUnsure } from './hand-in';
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

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const NOT_HANDED_IN = /were not handed in/i;
const COULD_NOT_CONFIRM = /could not confirm whether your answers were handed in/i;

function failure(status: number, code: string, reason: string) {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
}
const bad = () => failure(400, 'BAD_REQUEST', 'invalid_input');
const forbidden = () => failure(403, 'FORBIDDEN', 'wrong_site');

function deferred<T = unknown>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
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

const saved = () =>
  attemptView({
    revision: 7,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
  });
const submitted = () => ({
  outcome: 'submitted',
  attempt: progress({ state: 'waiting', endReason: 'handed_in', revision: 7 }),
});

async function openReview() {
  delivery.getAttempt.mutate.mockResolvedValue(saved());
  renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
}

/** Submit A is sent and its page is left. Then a new Review sends Submit B. */
async function aThenB(a: ReturnType<typeof deferred>, b: ReturnType<typeof deferred>) {
  await openReview();
  delivery.submit.mutate.mockReturnValueOnce(a.promise);
  click('Submit revision 7');
  click('Hand in');
  await later(0);
  cleanup();
  await openReview();
  delivery.submit.mutate.mockReturnValueOnce(b.promise);
  click('Submit revision 7');
  click('Hand in');
  await later(0);
}

describe('an older Submit that is refused while another may have worked (N2)', () => {
  it('does not say "not handed in" while another Submit is still running', async () => {
    const a = deferred();
    const b = deferred();
    await aThenB(a, b);
    await act(async () => a.reject(forbidden()));
    await later(0);
    expect(document.body).not.toHaveTextContent(NOT_HANDED_IN);
    expect(screen.getByText(COULD_NOT_CONFIRM)).toBeInTheDocument();
  });

  it('does not say it after the other Submit was lost', async () => {
    const a = deferred();
    const b = deferred();
    await aThenB(a, b);
    await act(async () => b.reject(new Error('offline')));
    await act(async () => a.reject(forbidden()));
    await later(0);
    expect(document.body).not.toHaveTextContent(NOT_HANDED_IN);
    expect(screen.getByText(COULD_NOT_CONFIRM)).toBeInTheDocument();
  });

  it('does not say it after the other Submit was accepted', async () => {
    const a = deferred();
    const b = deferred();
    await aThenB(a, b);
    await act(async () => b.resolve(submitted()));
    await act(async () => a.reject(forbidden()));
    await later(0);
    expect(document.body).not.toHaveTextContent(NOT_HANDED_IN);
    expect(screen.getByText(COULD_NOT_CONFIRM)).toBeInTheDocument();
  });

  it('does not say it for a final error that is not a refusal while another Submit is running', async () => {
    const a = deferred();
    const b = deferred();
    // B is the older one and is left running. A is on the page and gets the final error.
    await openReview();
    delivery.submit.mutate.mockReturnValueOnce(b.promise);
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    cleanup();
    await openReview();
    delivery.submit.mutate.mockReturnValueOnce(a.promise);
    delivery.getResult.mutate.mockResolvedValue({
      attempt: progress({ state: 'open', revision: 7 }),
    });
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    await act(async () => a.reject(bad()));
    await later(0);
    expect(document.body).not.toHaveTextContent(NOT_HANDED_IN);
  });

  it('still says it for a definite refusal when no other Submit exists', async () => {
    await openReview();
    delivery.submit.mutate.mockRejectedValueOnce(forbidden());
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    // Only this request is known to be refused, so that is what is said (never "not handed in").
    expect(screen.getByText(/hand-in request was refused/i)).toBeInTheDocument();
  });

  it('keeps accounts and sign-ins apart', () => {
    const one = { gone: new AbortController().signal } as never;
    const two = { gone: new AbortController().signal } as never;
    const sent = beginHandIn(one, 'a', ATTEMPT);
    sent.accepted();
    expect(handInUnsure(one, 'a', ATTEMPT)).toBe(true);
    expect(handInUnsure(one, 'b', ATTEMPT)).toBe(false);
    expect(handInUnsure(two, 'a', ATTEMPT)).toBe(false);
  });

  it('counts only a submitted reply as accepted, not stale, closed or access_ended', () => {
    const scope = { gone: new AbortController().signal } as never;
    for (const outcome of ['stale', 'closed', 'access_ended']) {
      const sent = beginHandIn(scope, 'a', ATTEMPT);
      sent.replied({ outcome });
      expect(handInUnsure(scope, 'a', ATTEMPT)).toBe(false);
      expect(handInMaybe(scope, 'a', ATTEMPT)).toBe(false);
    }
    const ok = beginHandIn(scope, 'a', ATTEMPT);
    ok.replied({ outcome: 'submitted' });
    expect(handInUnsure(scope, 'a', ATTEMPT)).toBe(true);
    expect(handInMaybe(scope, 'a', ATTEMPT)).toBe(false);
  });
});

describe('a reply that is too late for the page (N11)', () => {
  /** Submit is sent, and the page stops waiting for it. */
  async function sendAndPass(how: 'refusal' | 'timeout') {
    const reply = deferred();
    await openReview();
    delivery.submit.mutate.mockReturnValueOnce(reply.promise);
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    if (how === 'refusal') {
      // Another request about this attempt is refused: this one is now from an older gate state.
      await act(async () => {
        gateFor(currentScope() as never, 'account-1', attemptGateKey(ATTEMPT)).refuse(forbidden());
      });
    } else {
      await later(15_000);
    }
    expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(true);
    return reply;
  }

  it.each(['refusal', 'timeout'] as const)(
    'a late stale reply after a %s ends the count, and the page does not use it',
    async (how) => {
      const reply = await sendAndPass(how);
      await act(async () =>
        reply.resolve({ outcome: 'stale', attempt: progress({ revision: 9 }) }),
      );
      await later(0);
      expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(false);
      expect(handInUnsure(currentScope() as never, 'account-1', ATTEMPT)).toBe(false);
      expect(screen.queryByText(/revision 9/)).not.toBeInTheDocument();
    },
  );

  it.each(['refusal', 'timeout'] as const)(
    'a late submitted reply after a %s is remembered, and opens the result only if not refused',
    async (how) => {
      const reply = await sendAndPass(how);
      await act(async () => reply.resolve(submitted()));
      await later(0);
      expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(false);
      expect(handInUnsure(currentScope() as never, 'account-1', ATTEMPT)).toBe(true);
      if (how === 'refusal') {
        expect(navigation.go).not.toHaveBeenCalled();
        return;
      }
      // Review may no longer show the attempt as open, so it goes to the real result.
      expect(navigation.go).toHaveBeenCalledWith({
        to: `/assessments/${ATTEMPT}/result`,
        replace: true,
      });
    },
  );

  it.each(['refusal', 'timeout'] as const)(
    'a late final error after a %s ends the count',
    async (how) => {
      const reply = await sendAndPass(how);
      await act(async () => reply.reject(bad()));
      await later(0);
      expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(false);
      expect(handInUnsure(currentScope() as never, 'account-1', ATTEMPT)).toBe(false);
    },
  );

  it.each([
    ['a connection failure', () => new Error('offline')],
    ['a cancellation', () => new DOMException('aborted', 'AbortError')],
    ['a 503', () => failure(503, 'INTERNAL_SERVER_ERROR', 'unavailable')],
    ['a 429', () => failure(429, 'TOO_MANY_REQUESTS', 'slow_down')],
  ])('%s leaves the request unknown', async (_name, make) => {
    const reply = await sendAndPass('timeout');
    await act(async () => reply.reject(make()));
    await later(0);
    expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(true);
  });
});
