// @vitest-environment jsdom
/*
 * The shell can hide a page without unmounting it, and effects stop while it is hidden. A request
 * that was already running can still be refused in that time. When the page shows again, none of
 * its private data may be there, from the first frame, and only a new request the person makes
 * (Try again) or opening the page afresh may load it again.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Activity, useState, type ReactNode } from 'react';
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
  choices,
  mineAttempt,
  minePage,
  mineStep,
  navigation,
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
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
const never = () => new Promise<never>(() => undefined);

const refusals = [
  [401, 'UNAUTHORIZED', 'signed_out'],
  [403, 'FORBIDDEN', 'wrong_site'],
  [404, 'NOT_FOUND', 'not_found'],
] as const;

function refused(status: number, code: string, reason: string) {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
}

function held<T>() {
  let release: (value: T) => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { promise, release, fail };
}

function Switch({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<'visible' | 'hidden'>('visible');
  return (
    <>
      <button onClick={() => setMode(mode === 'visible' ? 'hidden' : 'visible')}>toggle</button>
      <Activity mode={mode}>{children}</Activity>
    </>
  );
}
const toggle = async () => {
  click('toggle');
  await later(0);
};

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

const reviewView = () =>
  attemptView({
    revision: 7,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
    serverNow: at(0),
    dueAt: at(600),
    cutoffAt: at(605),
  });

describe.each(refusals)('a page hidden while a request is refused, %i', (status, code, reason) => {
  const error = () => refused(status, code, reason);

  it('the review page comes back with nothing private, and Try again works', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    renderPage(
      <Switch>
        <ReviewPage params={{ attemptId: ATTEMPT }} />
      </Switch>,
    );
    await later(0);
    expect(screen.getByText('Blue')).toBeInTheDocument();
    const submit = held<unknown>();
    delivery.submit.mutate.mockReturnValueOnce(submit.promise);
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    await toggle();
    // Nothing the page does can bring the data back now: any new request just hangs.
    delivery.getAttempt.mutate.mockReturnValue(never());
    await act(async () => submit.fail(error()));
    await toggle();
    expect(screen.queryByText('Blue')).not.toBeInTheDocument();
    expect(screen.queryByText('Protocol quiz')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Submit revision/ })).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    click('Try again');
    await later(0);
    expect(screen.getByText('Blue')).toBeInTheDocument();
  });

  it('the result page comes back with nothing private, and Try again works', async () => {
    const data = () =>
      resultView(
        {
          feedback: 'Good work on the protocol.',
          application: { id: 'app-1', state: 'updating' },
          next: 'system',
        },
        { state: 'passed', savedAt: '2026-12-01T10:44:00.000Z', answers: { q1: choices('b') } },
      );
    delivery.getResult.mutate.mockResolvedValue(data());
    renderPage(
      <Switch>
        <ResultPage params={{ attemptId: ATTEMPT }} />
      </Switch>,
    );
    await later(0);
    const poll = held<unknown>();
    delivery.getResult.mutate.mockReturnValueOnce(poll.promise);
    await later(2_000);
    await toggle();
    delivery.getResult.mutate.mockReturnValue(never());
    await act(async () => poll.fail(error()));
    await toggle();
    expect(screen.queryByText('Good work on the protocol.')).not.toBeInTheDocument();
    expect(screen.queryByText('Blue')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'View application' })).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    delivery.getResult.mutate.mockResolvedValue(data());
    click('Try again');
    await later(0);
    expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
  });

  it('the attempt page comes back with no questions, and Try again works', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    renderPage(
      <Switch>
        <AttemptPage params={{ attemptId: ATTEMPT }} />
      </Switch>,
    );
    await later(0);
    expect(screen.getByText('Pick one colour')).toBeInTheDocument();
    const refresh = held<unknown>();
    delivery.getAttempt.mutate.mockReturnValueOnce(refresh.promise);
    await later(30_000);
    await toggle();
    delivery.getAttempt.mutate.mockReturnValue(never());
    await act(async () => refresh.fail(error()));
    await toggle();
    expect(screen.queryByText('Pick one colour')).not.toBeInTheDocument();
    expect(screen.queryByText('Protocol quiz')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    click('Try again');
    await later(0);
    expect(screen.getByText('Pick one colour')).toBeInTheDocument();
  });

  it('the Start page comes back with nothing private, and Try again works', async () => {
    const view = () => ({
      state: { status: 'ready' },
      serverNow: at(0),
      assessment: {
        id: STEP,
        title: 'Protocol quiz',
        kind: 'quiz',
        instructions: 'Answer every question.',
        itemCount: 5,
        rules: {
          passScore: 60,
          maxAttempts: 2,
          retakeCooldownHours: 24,
          timeLimitSeconds: null,
          resultValidDays: 365,
        },
        timeLimitWithExtraSeconds: null,
        attemptsLeft: 2,
        extraTime: { status: 'none', percent: null },
        currentPass: null,
      },
      latestAttemptId: null,
      applicationId: 'app-1',
    });
    delivery.getStart.mutate.mockResolvedValue(view());
    renderPage(
      <Switch>
        <StartStep params={{ applicationStepId: STEP }} />
      </Switch>,
    );
    await later(0);
    expect(screen.getByText('Answer every question.')).toBeInTheDocument();
    const start = held<unknown>();
    delivery.start.mutate.mockReturnValueOnce(start.promise);
    click('Start quiz');
    await later(0);
    await toggle();
    delivery.getStart.mutate.mockReturnValue(never());
    await act(async () => start.fail(error()));
    await toggle();
    expect(screen.queryByText('Answer every question.')).not.toBeInTheDocument();
    expect(screen.queryByText('Protocol quiz')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start quiz' })).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    delivery.getStart.mutate.mockResolvedValue(view());
    click('Try again');
    await later(0);
    expect(screen.getByText('Answer every question.')).toBeInTheDocument();
  });

  it('My assessments stays refused when it is hidden and shown again, until Try again', async () => {
    delivery.listMine.query.mockResolvedValueOnce(
      minePage({
        steps: [mineStep('s1', 'First step')],
        attempts: [mineAttempt('a1', 'First attempt')],
        nextCursor: 'c1',
      }),
    );
    renderPage(
      <Switch>
        <Assessments />
      </Switch>,
    );
    await later(0);
    delivery.listMine.query.mockRejectedValueOnce(error());
    click('Load more');
    await later(0);
    expect(screen.queryByText('First step')).not.toBeInTheDocument();
    // Showing the page again must not load it. Only a request the person makes can.
    delivery.listMine.query.mockResolvedValue(
      minePage({ steps: [mineStep('s1', 'First step')], nextCursor: null }),
    );
    await toggle();
    await toggle();
    await later(0);
    expect(screen.queryByText('First step')).not.toBeInTheDocument();
    expect(screen.queryByText('First attempt')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(delivery.listMine.query).toHaveBeenCalledTimes(2);
    click('Try again');
    await later(0);
    expect(screen.getByText('First step')).toBeInTheDocument();
  });
});

it('My assessments cancels a request that is running when the page is hidden, so no refusal can arrive then', async () => {
  delivery.listMine.query.mockResolvedValueOnce(
    minePage({ steps: [mineStep('s1', 'First step')], nextCursor: 'c1' }),
  );
  renderPage(
    <Switch>
      <Assessments />
    </Switch>,
  );
  await later(0);
  let signal: AbortSignal | undefined;
  delivery.listMine.query.mockImplementationOnce(
    (_input: unknown, options: { signal: AbortSignal }) => {
      signal = options.signal;
      return never();
    },
  );
  click('Load more');
  await later(0);
  expect(signal?.aborted).toBe(false);
  await toggle();
  expect(signal?.aborted).toBe(true);
});

const readyStart = () => ({
  state: { status: 'ready' },
  serverNow: at(0),
  assessment: {
    id: STEP,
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

it('does not move the browser for a Start reply that comes after the person has left the page', async () => {
  const start = held<unknown>();
  delivery.getStart.mutate.mockResolvedValue(readyStart());
  delivery.start.mutate.mockReturnValueOnce(start.promise);
  renderPage(<StartStep params={{ applicationStepId: STEP }} />);
  await later(0);
  click('Start quiz');
  await later(0);
  cleanup();
  await act(async () => start.release({ attemptId: ATTEMPT, start: {} }));
  await later(0);
  expect(navigation.go).not.toHaveBeenCalled();
});

it('does not move the browser for a Start reply that came while the page was hidden', async () => {
  const start = held<unknown>();
  delivery.getStart.mutate.mockResolvedValue({
    state: { status: 'ready' },
    serverNow: at(0),
    assessment: {
      id: STEP,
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
  delivery.start.mutate.mockReturnValueOnce(start.promise);
  renderPage(
    <Switch>
      <StartStep params={{ applicationStepId: STEP }} />
    </Switch>,
  );
  await later(0);
  click('Start quiz');
  await later(0);
  await toggle();
  await act(async () => start.release({ attemptId: ATTEMPT, start: {} }));
  await later(0);
  expect(navigation.go).not.toHaveBeenCalled();
  await toggle();
  expect(navigation.go).toHaveBeenCalledTimes(1);
});
