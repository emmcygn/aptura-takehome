// @vitest-environment jsdom
/*
 * When the sign-in has ended, or the server says the person is signed out (401), every quiz page
 * says so in words that fit, and offers the one thing that works: signing in again. It offers no
 * Try again, which could not work. The message is an alert, and takes focus only if the person was
 * using the page. Other refusals keep Try again.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import StartStep from './start-step.page';
import {
  ATTEMPT,
  STEP,
  attemptView,
  currentScope,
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
const PRIVATE = /Protocol quiz|Pick one colour|Read each question/;

function failure(status: number, code: string, reason: string) {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
}

const start = {
  state: { status: 'ready' },
  serverNow: '2026-12-01T10:00:00.000Z',
  latestAttemptId: null,
  applicationId: null,
  assessment: {
    id: ATTEMPT,
    title: 'Protocol quiz',
    kind: 'quiz',
    instructions: 'Read each question.',
    itemCount: 2,
    rules: {
      timeLimitSeconds: null,
      passScore: 60,
      maxAttempts: null,
      retakeCooldownHours: 0,
      resultValidDays: null,
    },
    timeLimitWithExtraSeconds: null,
    attemptsLeft: null,
    currentPass: null,
    extraTime: { status: 'none', percent: null },
  },
};

const pages: Array<[string, () => ReactElement]> = [
  ['the attempt page', () => <AttemptPage params={{ attemptId: ATTEMPT }} />],
  ['Review', () => <ReviewPage params={{ attemptId: ATTEMPT }} />],
  ['Result', () => <ResultPage params={{ attemptId: ATTEMPT }} />],
  ['Start', () => <StartStep params={{ applicationStepId: STEP }} />],
  ['My assessments', () => <Assessments />],
];

function load() {
  delivery.getAttempt.mutate.mockResolvedValue(attemptView({ revision: 2 }));
  delivery.getResult.mutate.mockResolvedValue(resultView({ next: 'nobody' }, { state: 'passed' }));
  delivery.getStart.mutate.mockResolvedValue(start);
  delivery.listMine.query.mockResolvedValue(
    minePage({
      attempts: [
        {
          attemptId: ATTEMPT,
          title: 'Protocol quiz',
          kind: 'quiz',
          state: 'passed',
          startedAt: '2026-11-01T10:00:00.000Z',
          endedAt: '2026-11-01T10:10:00.000Z',
        },
      ],
    }),
  );
}

/**
 * Says the session ended, and how to sign in again. Try again only while the sign-in has not
 * ended, because only then can it work.
 */
function expectSignedOutPage(retry: boolean) {
  const alert = screen.getByRole('alert');
  expect(alert).toHaveTextContent('Your session has ended');
  expect(alert).toHaveTextContent('Sign in again to carry on.');
  expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/sign-in');
  expect(screen.queryByRole('button', { name: 'Try again' }) !== null).toBe(retry);
  expect(document.body).not.toHaveTextContent(/could not be loaded|This was refused/);
  expect(document.body).not.toHaveTextContent(PRIVATE);
}

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  load();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe.each(pages)('%s', (_name, page) => {
  it('when the sign-in ends while it is open, moves focus only if it was in use', async () => {
    renderPage(page());
    await later(0);
    expect(document.body).toHaveTextContent(PRIVATE);
    // The person was using the page.
    const inside = document.querySelector<HTMLElement>('a[href], button:not([disabled])');
    inside?.focus();
    expect(document.activeElement).toBe(inside);
    act(() => currentScope().ended.abort());
    await later(0);
    expectSignedOutPage(false);
    expect(screen.getByRole('alert')).toContainElement(document.activeElement as HTMLElement);
  });

  it('when its first read gets a 401, with Try again while the sign-in has not ended', async () => {
    const error = failure(401, 'UNAUTHORIZED', 'signed_out');
    delivery.getAttempt.mutate.mockRejectedValue(error);
    delivery.getResult.mutate.mockRejectedValue(error);
    delivery.getStart.mutate.mockRejectedValue(error);
    delivery.listMine.query.mockRejectedValue(error);
    renderPage(page());
    await later(0);
    expectSignedOutPage(true);
    // The sign-in then ends, as the shell does after a 401. Try again could no longer work.
    act(() => currentScope().ended.abort());
    await later(0);
    expectSignedOutPage(false);
  });

  it('keeps Try again for a refusal that is not about the sign-in', async () => {
    const error = failure(403, 'FORBIDDEN', 'wrong_role');
    delivery.getAttempt.mutate.mockRejectedValue(error);
    delivery.getResult.mutate.mockRejectedValue(error);
    delivery.getStart.mutate.mockRejectedValue(error);
    delivery.listMine.query.mockRejectedValue(error);
    renderPage(page());
    await later(0);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This action is unavailable for your account.',
    );
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull();
  });
});
