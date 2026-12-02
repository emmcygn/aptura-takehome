// @vitest-environment jsdom
/*
 * Start paths that are exactly ours, IDs that mean the same attempt however they are spelled, and
 * a queue that is never put to use after its sign-in has ended.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import type { ApiScope } from '../../trpc';
import AttemptPage from './attempt.page';
import { acquireQueue, peekQueue } from './attempt-queues';
import { safePath } from './format';
import { attemptGateKey, gateFor } from './refusal-gate';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import StartStep from './start-step.page';
import { attemptView, currentScope, renderPage, resetKit, resultView, rpc } from './test-kit';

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

describe('Start paths from the server', () => {
  const lower = '01936f3e-7b1a-7c3d-8e4f-0123456789ab';
  const upper = lower.toUpperCase();
  const mixed = '01936F3e-7B1a-7c3D-8e4F-0123456789Ab';

  it.each([
    `/assessments/start/step/${upper}`,
    `/assessments/start/step/${mixed}`,
    `/assessments/start/project/${upper}/${mixed}?consentKind=offer&consentId=${upper}`,
  ])('still accepts capital letters in the IDs: %s', (path) => {
    expect(safePath(path)).toBe(path);
  });

  it.each([
    `/ASSESSMENTS/start/step/${lower}`,
    `/assessments/START/step/${lower}`,
    `/assessments/start/STEP/${lower}`,
    `/assessments/start/PROJECT/${lower}/${lower}`,
    `/assessments/start/project/${lower}/${lower}?consentKind=OFFER&consentId=${lower}`,
    `/assessments/start/project/${lower}/${lower}?CONSENTKIND=offer&consentId=${lower}`,
    `/assessments/start/project/${lower}/${lower}?consentKind=invitation&CONSENTID=${lower}`,
  ])('refuses capital letters in the route and query words: %s', (path) => {
    expect(safePath(path)).toBeNull();
  });
});

describe('the same attempt in capital and small letters', () => {
  const lower = '01936f3e-7b1a-7c3d-8e4f-0123456789ab';
  const upper = lower.toUpperCase();

  it.each([
    ['the attempt page', AttemptPage, 'getAttempt'],
    ['the review page', ReviewPage, 'getAttempt'],
    ['the result page', ResultPage, 'getResult'],
  ] as const)('asks the server about %s with the small-letter ID', async (_name, Page, call) => {
    delivery.getAttempt.mutate.mockResolvedValue(attemptView());
    delivery.getResult.mutate.mockResolvedValue(resultView({}, { state: 'passed' }));
    renderPage(<Page params={{ attemptId: upper }} />);
    await later(0);
    expect(delivery[call].mutate.mock.calls[0]?.[0]).toEqual({ attemptId: lower });
  });

  it('shares one queue and one gate between both spellings', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(attemptView());
    renderPage(<AttemptPage params={{ attemptId: upper }} />);
    await later(0);
    expect(peekQueue(currentScope() as never, 'account-1', lower)).toBeDefined();
    expect(peekQueue(currentScope() as never, 'account-1', upper)).toBeUndefined();
    const first = peekQueue(currentScope() as never, 'account-1', lower);
    expect(first).toBeDefined();
    cleanup();
    // The page for the small-letter spelling takes the same queue the capital-letter page made.
    renderPage(<AttemptPage params={{ attemptId: lower }} />);
    await later(0);
    expect(peekQueue(currentScope() as never, 'account-1', lower)).toBe(first);
    cleanup();
    // And the capital-letter page again shows the same attempt, which one refusal takes away.
    renderPage(<AttemptPage params={{ attemptId: upper }} />);
    await later(0);
    expect(screen.getByText('Pick one colour')).toBeInTheDocument();
    await act(async () => {
      gateFor(currentScope() as never, 'account-1', attemptGateKey(lower)).refuse(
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
      peekQueue(currentScope() as never, 'account-1', lower)?.queue.wipe();
    });
    await later(0);
    expect(screen.queryByText('Pick one colour')).not.toBeInTheDocument();
    expect(
      delivery.getAttempt.mutate.mock.calls.every(([input]) => input.attemptId === lower),
    ).toBe(true);
  });

  it('uses the small-letter Start ID for the page and its gate', async () => {
    const stepLower = '01936f3e-7b1a-7c3d-8e4f-0123456789ac';
    delivery.getStart.mutate.mockResolvedValue({
      state: { status: 'ready' },
      serverNow: '2026-12-01T10:00:00.000Z',
      assessment: {
        id: stepLower,
        title: 'Protocol quiz',
        kind: 'quiz',
        instructions: '',
        itemCount: 2,
        rules: {
          passScore: 60,
          maxAttempts: null,
          retakeCooldownHours: null,
          timeLimitSeconds: null,
          resultValidDays: null,
        },
        timeLimitWithExtraSeconds: null,
        attemptsLeft: null,
        extraTime: { status: 'none', percent: null },
        currentPass: null,
      },
      latestAttemptId: null,
      applicationId: null,
    });
    renderPage(<StartStep params={{ applicationStepId: stepLower.toUpperCase() }} />);
    await later(0);
    expect(delivery.getStart.mutate.mock.calls[0]?.[0]).toEqual({
      target: { kind: 'application_step', applicationStepId: stepLower },
    });
    const key = `start:${JSON.stringify({ kind: 'application_step', applicationStepId: stepLower })}`;
    const gate = gateFor(currentScope() as never, 'account-1', key);
    // The page reads this very gate: refusing it takes the page's data away.
    expect(screen.getByText('Protocol quiz')).toBeInTheDocument();
    await act(async () => {
      gate.refuse(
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
    });
    expect(screen.queryByText('Protocol quiz')).not.toBeInTheDocument();
  });
});

describe('account and sign-in separation (queues and gates)', () => {
  const signIn = () => {
    const ended = new AbortController();
    return { ended, scope: { gone: ended.signal } as unknown as ApiScope };
  };
  const addQueue = (scope: ApiScope, accountId: string) => {
    const acquired = acquireQueue(
      { scope, accountId, attemptId: 'same', delivery: {} as never },
      attemptView() as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    acquired.entry.attach(() => undefined)();
  };
  const refusal = () =>
    new TRPCClientError('no', {
      cause: new HttpFailure(new Response(null, { status: 403 }), {
        error: {
          message: 'no',
          code: -32003,
          data: { code: 'FORBIDDEN', httpStatus: 403, reason: 'wrong_site' },
        },
      }),
    });

  it('keeps queues for two accounts apart in one sign-in', () => {
    const one = signIn();
    try {
      addQueue(one.scope, 'u1');
      expect(peekQueue(one.scope, 'u2', 'same')).toBeUndefined();
    } finally {
      one.ended.abort();
    }
  });

  it('keeps queues for one account apart in two sign-ins', () => {
    const one = signIn();
    const two = signIn();
    try {
      addQueue(one.scope, 'u1');
      expect(peekQueue(two.scope, 'u1', 'same')).toBeUndefined();
    } finally {
      one.ended.abort();
      two.ended.abort();
    }
  });

  it('keeps gates for two accounts apart in one sign-in', () => {
    const one = signIn();
    gateFor(one.scope, 'u1', 'same').refuse(refusal());
    expect(gateFor(one.scope, 'u2', 'same').getSnapshot().refused).toBe(false);
  });

  it('keeps gates for one account apart in two sign-ins', () => {
    const one = signIn();
    const two = signIn();
    gateFor(one.scope, 'u1', 'same').refuse(refusal());
    expect(gateFor(two.scope, 'u1', 'same').getSnapshot().refused).toBe(false);
  });
});

describe('a queue whose sign-in has ended', () => {
  function setup() {
    const ended = new AbortController();
    const scope = { gone: ended.signal } as unknown as ApiScope;
    const delivery = { saveAnswers: { mutate: () => new Promise(() => undefined) } };
    const acquired = acquireQueue(
      { scope, accountId: 'u1', attemptId: 'a1', delivery: delivery as never },
      attemptView({
        serverNow: '2026-12-01T10:00:00.000Z',
        dueAt: '2026-12-01T10:05:00.000Z',
      }) as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    return { ended, scope, entry: acquired.entry };
  }

  it('is not put to use when a page attaches after the sign-in ended', () => {
    const { ended, scope, entry } = setup();
    ended.abort();
    const heard = vi.fn();
    const add = vi.spyOn(scope.gone, 'addEventListener');
    const timers = vi.getTimerCount();
    const detach = entry.attach(heard);
    detach();
    expect(heard).not.toHaveBeenCalled();
    expect(peekQueue(scope, 'u1', 'a1')).toBeUndefined();
    expect(entry.queue.getSnapshot().stopped).toBe(true);
    expect(entry.queue.getSnapshot().answers).toEqual({});
    expect(add).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(timers);
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});
