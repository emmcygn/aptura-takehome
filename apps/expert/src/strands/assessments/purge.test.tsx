// @vitest-environment jsdom
/*
 * A 401, 403 or 404 means this page is not this person's to see. Whichever request brings it back,
 * everything private on the page goes at once, a reply to an earlier request cannot bring it back,
 * and nothing keeps polling. A new request the person makes may load the page again.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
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

// Some tests here refuse an extra-time request, so they need the page with extra time on. The live
// value is off; `extra-time-off.test.tsx` tests that.
vi.mock('./extra-time-open', () => ({ EXTRA_TIME_OPEN: true }));
vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();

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

/** A reply that is held until the test lets it go. */
function held<T>() {
  let release: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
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

// A timed attempt with answers saved, so Review shows them and keeps checking the clock.
const reviewView = () =>
  attemptView({
    revision: 7,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
    serverNow: at(0),
    dueAt: at(600),
    cutoffAt: at(605),
  });

const reviewHasNothing = () => {
  expect(screen.queryByText('Blue')).not.toBeInTheDocument();
  expect(screen.queryByText('Protocol quiz')).not.toBeInTheDocument();
  expect(screen.queryByText('Pick one colour')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Submit revision/ })).not.toBeInTheDocument();
};

describe.each(refusals)('the review page, on a %i', (status, code, reason) => {
  const error = () => refused(status, code, reason);
  const open = async () => {
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText('Blue')).toBeInTheDocument();
  };

  it('shows nothing private after a refused 30-second check', async () => {
    await open();
    delivery.getAttempt.mutate.mockRejectedValue(error());
    await later(30_000);
    reviewHasNothing();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('shows nothing private after a refused check after the cutoff', async () => {
    await open();
    delivery.getResult.mutate.mockRejectedValue(error());
    await later(606_000);
    reviewHasNothing();
  });

  it('shows nothing private after a refused hand-in, even with nothing unsaved', async () => {
    await open();
    delivery.submit.mutate.mockRejectedValue(error());
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    reviewHasNothing();
    expect(navigation.go).not.toHaveBeenCalled();
  });

  it('shows nothing private after a refused check that follows a lost hand-in reply', async () => {
    await open();
    delivery.submit.mutate.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(
      new TRPCClientError('bad', {
        cause: new HttpFailure(new Response(null, { status: 400 }), {
          error: {
            message: 'bad',
            code: -32600,
            data: { code: 'BAD_REQUEST', httpStatus: 400, reason: 'invalid_input' },
          },
        }),
      }),
    );
    delivery.getResult.mutate.mockRejectedValue(error());
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    reviewHasNothing();
  });

  // Not a test of an epoch check: a 30-second check only passes progress on, and never carries the
  // page's data, so a late reply from it could not restore the page whatever the check did. The
  // late-reply checks are tested in guarded.test.tsx and review-deadline.test.tsx.
  it('a 30-second check that turns up after the refusal leaves the page without data', async () => {
    await open();
    const slow = held<unknown>();
    delivery.getAttempt.mutate.mockReturnValueOnce(slow.promise);
    await later(30_000);
    delivery.submit.mutate.mockRejectedValue(error());
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    await act(async () => slow.release(reviewView()));
    await later(0);
    reviewHasNothing();
  });

  // The page is gone when the reply comes, and opening the result is a state change on that gone
  // page. So this holds even without a late-reply check there. What the epoch check protects is
  // the queue of a page opened afterwards: see review-deadline.test.tsx.
  it('a hand-in reply that turns up after the refusal opens nothing, because the page is gone', async () => {
    await open();
    const slow = held<unknown>();
    delivery.submit.mutate.mockReturnValueOnce(slow.promise);
    click('Submit revision 7');
    click('Hand in');
    await later(0);
    delivery.getAttempt.mutate.mockRejectedValue(error());
    await later(30_000);
    await act(async () => slow.release({ outcome: 'submitted', attempt: reviewView().progress }));
    await later(0);
    reviewHasNothing();
    expect(navigation.go).not.toHaveBeenCalled();
  });

  it('loads the page again when the person tries again and the server allows it', async () => {
    await open();
    delivery.getAttempt.mutate.mockRejectedValueOnce(error());
    await later(30_000);
    reviewHasNothing();
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    click('Try again');
    await later(0);
    expect(screen.getByText('Blue')).toBeInTheDocument();
  });

  it('stops checking after a refusal, and starts again only after a page load', async () => {
    await open();
    delivery.getAttempt.mutate.mockRejectedValue(error());
    await later(30_000);
    delivery.getResult.mutate.mockClear();
    delivery.getAttempt.mutate.mockClear();
    await later(1_200_000);
    expect(delivery.getAttempt.mutate).not.toHaveBeenCalled();
    expect(delivery.getResult.mutate).not.toHaveBeenCalled();
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    click('Try again');
    await later(0);
    expect(delivery.getAttempt.mutate).toHaveBeenCalledTimes(1);
    await later(30_000);
    expect(delivery.getAttempt.mutate.mock.calls.length).toBeGreaterThan(1);
  });
});

const resultWithData = () =>
  resultView(
    {
      feedback: 'Good work on the protocol.',
      application: { id: 'app-1', state: 'updating' },
      next: 'system',
    },
    { state: 'passed', savedAt: '2026-12-01T10:44:00.000Z', answers: { q1: choices('b') } },
  );
const resultHasNothing = () => {
  expect(screen.queryByText('Good work on the protocol.')).not.toBeInTheDocument();
  expect(screen.queryByText('Blue')).not.toBeInTheDocument();
  expect(screen.queryByText('Protocol quiz')).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'View application' })).not.toBeInTheDocument();
};

describe.each(refusals)('the result page, on a %i', (status, code, reason) => {
  const error = () => refused(status, code, reason);
  const open = async () => {
    delivery.getResult.mutate.mockResolvedValue(resultWithData());
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
  };

  it('shows nothing private after a refused poll, and stops polling', async () => {
    await open();
    delivery.getResult.mutate.mockRejectedValue(error());
    await later(2_000);
    resultHasNothing();
    delivery.getResult.mutate.mockClear();
    await later(120_000);
    expect(delivery.getResult.mutate).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  // One poll is held. A page checks one thing at a time, so the next check, which is refused, can
  // only be sent once the held one has timed out. The held reply then turns up after the refusal.
  // The result page's own state is thrown away with the page, so a late reply cannot reach it.
  it('a poll reply that turns up after the refusal leaves the page without data', async () => {
    await open();
    const slow = held<unknown>();
    delivery.getResult.mutate.mockReturnValueOnce(slow.promise);
    await later(2_000);
    delivery.getResult.mutate.mockRejectedValue(error());
    await later(20_000);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await act(async () => slow.release(resultWithData()));
    await later(0);
    resultHasNothing();
  });

  it('shows nothing private after a refused Check again', async () => {
    await open();
    delivery.getResult.mutate.mockResolvedValue(resultWithData());
    await later(60_000);
    delivery.getResult.mutate.mockRejectedValue(error());
    click('Check again');
    await later(0);
    resultHasNothing();
  });

  it('loads again after a new request that the server allows', async () => {
    await open();
    delivery.getResult.mutate.mockRejectedValueOnce(error());
    await later(2_000);
    resultHasNothing();
    delivery.getResult.mutate.mockResolvedValue(resultWithData());
    click('Try again');
    await later(0);
    expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
  });
});

describe.each(refusals)('the attempt page, on a %i', (status, code, reason) => {
  const error = () => refused(status, code, reason);
  const timed = () => attemptView({ serverNow: at(0), dueAt: at(600), cutoffAt: at(605) });
  const open = async () => {
    delivery.getAttempt.mutate.mockResolvedValue(timed());
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText('Pick one colour')).toBeInTheDocument();
  };
  const nothing = () => {
    expect(screen.queryByText('Pick one colour')).not.toBeInTheDocument();
    expect(screen.queryByText('Protocol quiz')).not.toBeInTheDocument();
    expect(screen.queryByText('Read each question.')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  };

  it('shows no questions after a refused 30-second check, and stops checking', async () => {
    await open();
    delivery.getAttempt.mutate.mockRejectedValue(error());
    await later(30_000);
    nothing();
    delivery.getAttempt.mutate.mockClear();
    await later(300_000);
    expect(delivery.getAttempt.mutate).not.toHaveBeenCalled();
  });

  it('shows no questions after a refused check after the cutoff, and stops checking', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({ serverNow: at(0), dueAt: at(2), cutoffAt: at(7) }),
    );
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    delivery.getResult.mutate.mockRejectedValue(error());
    await later(8_000);
    nothing();
    delivery.getResult.mutate.mockClear();
    await later(60_000);
    expect(delivery.getResult.mutate).not.toHaveBeenCalled();
  });

  it('starts checking again only after a page load that the server allows', async () => {
    await open();
    delivery.getAttempt.mutate.mockRejectedValueOnce(error());
    await later(30_000);
    nothing();
    delivery.getAttempt.mutate.mockResolvedValue(timed());
    click('Try again');
    await later(0);
    expect(screen.getByText('Pick one colour')).toBeInTheDocument();
    delivery.getAttempt.mutate.mockClear();
    await later(30_000);
    expect(delivery.getAttempt.mutate).toHaveBeenCalled();
  });
});

describe.each(refusals)('My assessments, on a %i', (status, code, reason) => {
  const error = () => refused(status, code, reason);
  const firstPage = () =>
    minePage({
      steps: [mineStep('s1', 'First step')],
      attempts: [mineAttempt('a1', 'First attempt')],
      nextCursor: 'c1',
    });
  const open = async () => {
    delivery.listMine.query.mockResolvedValueOnce(firstPage());
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getByText('First step')).toBeInTheDocument();
  };
  const nothing = () => {
    expect(screen.queryByText('First step')).not.toBeInTheDocument();
    expect(screen.queryByText('First attempt')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  };

  it('shows no rows after a refused refresh', async () => {
    await open();
    delivery.listMine.query.mockRejectedValueOnce(error());
    click('Refresh');
    await later(0);
    nothing();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('shows no rows after a refused Load more', async () => {
    await open();
    delivery.listMine.query.mockRejectedValueOnce(error());
    click('Load more');
    await later(0);
    nothing();
  });

  it('does not bring rows back when a Load more reply turns up after the refusal', async () => {
    await open();
    const slow = held<unknown>();
    delivery.listMine.query.mockReturnValueOnce(slow.promise);
    click('Load more');
    await later(0);
    delivery.listMine.query.mockRejectedValueOnce(error());
    click('Refresh');
    await later(0);
    await act(async () =>
      slow.release(minePage({ steps: [mineStep('s2', 'Late step')], nextCursor: null })),
    );
    await later(0);
    nothing();
    expect(screen.queryByText('Late step')).not.toBeInTheDocument();
  });

  it('loads again when the person tries again and the server allows it', async () => {
    await open();
    delivery.listMine.query.mockRejectedValueOnce(error());
    click('Refresh');
    await later(0);
    delivery.listMine.query.mockResolvedValueOnce(firstPage());
    click('Try again');
    await later(0);
    expect(screen.getByText('First step')).toBeInTheDocument();
  });
});

const startView = () => ({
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
      timeLimitSeconds: 900,
      resultValidDays: 365,
    },
    timeLimitWithExtraSeconds: 900,
    attemptsLeft: 2,
    extraTime: { status: 'none', percent: null },
    currentPass: null,
  },
  latestAttemptId: 'old-attempt',
  applicationId: 'app-1',
});

describe.each(refusals)('the Start page, on a %i', (status, code, reason) => {
  const error = () => refused(status, code, reason);
  const open = async () => {
    delivery.getStart.mutate.mockResolvedValue(startView());
    renderPage(<StartStep params={{ applicationStepId: STEP }} />);
    await later(0);
    expect(screen.getByText('Answer every question.')).toBeInTheDocument();
  };
  const nothing = () => {
    expect(screen.queryByText('Answer every question.')).not.toBeInTheDocument();
    expect(screen.queryByText('Protocol quiz')).not.toBeInTheDocument();
    expect(screen.queryByText('Pass mark 60%')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start quiz' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'View your application' })).not.toBeInTheDocument();
  };

  it('shows nothing private when Start is refused', async () => {
    await open();
    delivery.start.mutate.mockRejectedValue(error());
    click('Start quiz');
    await later(0);
    nothing();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('shows nothing private when a request for extra time is refused', async () => {
    await open();
    delivery.getStart.mutate.mockResolvedValue(startView());
    rpc.assessments.extraTime.request.mutate.mockRejectedValue(error());
    click('Ask for extra time');
    await later(0);
    nothing();
  });

  // Moving on is an effect of the Start page, and the page is gone when the reply comes, so this
  // holds whatever the Start page checks. Hidden and left-the-page cases are in hidden.test.tsx.
  it('a Start reply that turns up after the refusal moves nothing, because the page is gone', async () => {
    await open();
    const slow = held<unknown>();
    delivery.start.mutate.mockReturnValueOnce(slow.promise);
    click('Start quiz');
    await later(0);
    rpc.assessments.extraTime.request.mutate.mockRejectedValue(error());
    click('Ask for extra time');
    await later(0);
    await act(async () => slow.release({ attemptId: ATTEMPT, start: startView() }));
    await later(0);
    nothing();
    expect(navigation.go).not.toHaveBeenCalled();
  });

  it('shows nothing private when the page is loaded again and refused', async () => {
    delivery.getStart.mutate.mockRejectedValue(error());
    renderPage(<StartStep params={{ applicationStepId: STEP }} />);
    await later(0);
    nothing();
  });

  it('loads again when the person tries again and the server allows it', async () => {
    await open();
    delivery.start.mutate.mockRejectedValue(error());
    click('Start quiz');
    await later(0);
    nothing();
    delivery.getStart.mutate.mockResolvedValue(startView());
    click('Try again');
    await later(0);
    expect(screen.getByText('Answer every question.')).toBeInTheDocument();
  });
});

describe('temporary errors leave what is on the page alone', () => {
  const temporary = [
    ['a lost connection', () => new Error('offline')],
    [
      '429',
      () =>
        new TRPCClientError('slow', {
          cause: new HttpFailure(new Response(null, { status: 429 }), {
            error: {
              message: 'slow',
              code: -32029,
              data: { code: 'TOO_MANY_REQUESTS', httpStatus: 429, reason: 'rate_limited' },
            },
          }),
        }),
    ],
    [
      '503',
      () =>
        new TRPCClientError('down', {
          cause: new HttpFailure(new Response(null, { status: 503 }), {
            error: {
              message: 'down',
              code: -32603,
              data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503, reason: 'not_ready' },
            },
          }),
        }),
    ],
  ] as const;

  it.each(temporary)('keeps the review page after %s', async (_name, make) => {
    delivery.getAttempt.mutate.mockResolvedValue(reviewView());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    delivery.getAttempt.mutate.mockRejectedValue(make());
    await later(30_000);
    expect(screen.getByText('Blue')).toBeInTheDocument();
  });

  it('keeps Start, and a blocked state in a good reply is not a refusal', async () => {
    delivery.getStart.mutate.mockResolvedValue({
      ...startView(),
      state: { status: 'blocked', reason: 'step_locked' },
    });
    renderPage(<StartStep params={{ applicationStepId: STEP }} />);
    await later(0);
    expect(screen.getByText('Answer every question.')).toBeInTheDocument();
    expect(screen.getByText(/Finish the earlier steps/)).toBeInTheDocument();
  });
});

describe('a refusal about one attempt', () => {
  it('does not clear the page for another attempt', async () => {
    const other = '01936f3e-7b1a-7c3d-8e4f-0123456789cc';
    delivery.getResult.mutate.mockImplementation(({ attemptId }: { attemptId: string }) =>
      attemptId === other
        ? Promise.reject(refused(404, 'NOT_FOUND', 'not_found'))
        : Promise.resolve(resultWithData()),
    );
    renderPage(
      <>
        <ResultPage params={{ attemptId: ATTEMPT }} />
        <ResultPage params={{ attemptId: other }} />
      </>,
    );
    await later(0);
    expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
    await later(10_000);
    expect(screen.getByText('Good work on the protocol.')).toBeInTheDocument();
  });
});
