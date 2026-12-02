// @vitest-environment jsdom
/*
 * Once the server has accepted a hand-in, no page may say or suggest that the attempt is still
 * open. That holds whichever page is showing, with or without a queue, and whatever an older read
 * says. Result reads the attempt again once, and then shows only how it really ended.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Activity, useState, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import { peekQueue } from './attempt-queues';
import { beginHandIn } from './hand-in';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import StartStep from './start-step.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  mineAttempt,
  minePage,
  navigation,
  progress,
  renderPage,
  resetKit,
  resultView,
  rpc,
  STEP,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const getResult = delivery.getResult.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const ACCEPTED = 'Your hand-in was accepted. Check the result.';
const OPEN = /still open|can still answer|Continue|In progress|in progress|may still go through/;
const OTHER = '01936f3e-7b1a-7c3d-8e4f-0123456789cd';
const ENDED = ['waiting', 'passed', 'not_passed', 'no_result', 'cancelled'] as const;

const openResult = () =>
  resultView({ next: 'expert' }, { state: 'open', endReason: null, revision: 7 });
const ended = (state: (typeof ENDED)[number] = 'passed') =>
  resultView({ next: 'nobody' }, { state, revision: 7, serverNow: '2026-12-01T10:00:09.000Z' });
const openAttempt = () => attemptView({ revision: 7, answers: { q1: choices('b') } });
const handedIn = () => ({
  outcome: 'submitted',
  attempt: progress({ state: 'waiting', endReason: 'handed_in', revision: 7 }),
});

function held() {
  let resolve: (value: unknown) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function refusal() {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status: 403 }), {
      error: {
        message: 'no',
        code: -32003,
        data: { code: 'FORBIDDEN', httpStatus: 403, reason: 'wrong_site' },
      },
    }),
  });
}

/** Hides and shows a page, as the shell does. */
function Switch({ children }: { children: ReactNode }) {
  const [hidden, setHidden] = useState(false);
  return (
    <>
      <button onClick={() => setHidden(!hidden)}>toggle</button>
      <Activity mode={hidden ? 'hidden' : 'visible'}>{children}</Activity>
    </>
  );
}
const toggle = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
  await later(0);
};
async function show(page: ReactElement) {
  renderPage(<Switch>{page}</Switch>);
  await later(0);
}

/** Sends a real Submit from Review, opened directly so there is no queue, and then leaves. */
async function submitThenLeave() {
  delivery.getAttempt.mutate.mockResolvedValue(openAttempt());
  await show(<ReviewPage params={{ attemptId: ATTEMPT }} />);
  const reply = held();
  delivery.submit.mutate.mockReturnValueOnce(reply.promise);
  fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
  fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
  await later(0);
  cleanup();
  navigation.go.mockClear();
  expect(peekQueue(currentScope() as never, 'account-1', ATTEMPT)).toBeUndefined();
  return () => act(async () => reply.resolve(handedIn()));
}
const accept = (attemptId = ATTEMPT, accountId = 'account-1', scope = currentScope()) =>
  act(() => beginHandIn(scope as never, accountId, attemptId).accepted());

function expectNothingOpen() {
  expect(document.body.textContent).not.toMatch(OPEN);
  expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Submit/ })).not.toBeInTheDocument();
}
const resultPage = <ResultPage params={{ attemptId: ATTEMPT }} />;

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

describe('an open Result page', () => {
  it.each(ENDED)(
    'drops "still open" at once, reads the attempt again once, and shows the real ending: %s',
    async (state) => {
      const accepted = await submitThenLeave();
      getResult.mockResolvedValueOnce(openResult());
      await show(resultPage);
      expect(screen.getByText('This attempt is still open')).toBeInTheDocument();
      const refresh = held();
      getResult.mockReturnValue(refresh.promise);
      await accepted();
      expect(screen.getByText(ACCEPTED)).toBeInTheDocument();
      expectNothingOpen();
      expect(screen.queryByText('Pick one colour')).not.toBeInTheDocument();
      expect(getResult).toHaveBeenCalledTimes(2);

      await act(async () => refresh.resolve(ended(state)));
      const headings = {
        waiting: 'Waiting for your result',
        passed: 'Passed',
        not_passed: 'Not passed',
        no_result: 'No result',
        cancelled: 'Cancelled',
      };
      expect(screen.getByRole('heading', { name: headings[state] })).toBeInTheDocument();
      expect(screen.queryByText(ACCEPTED)).not.toBeInTheDocument();
      expectNothingOpen();
      expect(getResult).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps the message when the read fails, or an older one says open, and can be checked again', async () => {
    const accepted = await submitThenLeave();
    getResult.mockResolvedValueOnce(openResult());
    await show(resultPage);
    getResult.mockRejectedValueOnce(new TypeError('Network unreachable'));
    await accepted();
    await later(60_000);
    expect(getResult).toHaveBeenCalledTimes(2);
    expect(screen.getByText(ACCEPTED)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/try again/i);
    expectNothingOpen();

    getResult.mockResolvedValueOnce(openResult());
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await later(0);
    expect(screen.getByText(ACCEPTED)).toBeInTheDocument();
    expectNothingOpen();

    getResult.mockResolvedValueOnce(ended());
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await later(0);
    expect(screen.getByRole('heading', { name: 'Passed' })).toBeInTheDocument();
  });

  it('shows the refusal, and nothing from the attempt, when the read is refused', async () => {
    const accepted = await submitThenLeave();
    getResult.mockResolvedValueOnce(openResult());
    await show(resultPage);
    getResult.mockRejectedValueOnce(refusal());
    await accepted();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Protocol quiz|Pick one colour/);
    expectNothingOpen();
  });

  it.each(['open', 'access_ended'])(
    'is not put back by an older "%s" read after the real ending',
    async (state) => {
      await accept();
      getResult.mockResolvedValueOnce(ended());
      await show(resultPage);
      expect(screen.getByRole('heading', { name: 'Passed' })).toBeInTheDocument();
      getResult.mockResolvedValue(resultView({ next: 'expert' }, { state, endReason: null }));
      await toggle();
      await toggle();
      expect(screen.getByRole('heading', { name: 'Passed' })).toBeInTheDocument();
      expectNothingOpen();
    },
  );

  it('opened later, with an older first read, reads once more and shows the ending', async () => {
    const accepted = await submitThenLeave();
    await accepted();
    getResult.mockResolvedValueOnce(openResult());
    const refresh = held();
    getResult.mockReturnValueOnce(refresh.promise);
    await show(resultPage);
    expect(screen.getByText(ACCEPTED)).toBeInTheDocument();
    expectNothingOpen();
    expect(getResult).toHaveBeenCalledTimes(2);
    await act(async () => refresh.resolve(ended('not_passed')));
    expect(screen.getByRole('heading', { name: 'Not passed' })).toBeInTheDocument();
  });

  it('is right when it is shown again after the reply came while it was hidden', async () => {
    const accepted = await submitThenLeave();
    getResult.mockResolvedValueOnce(openResult());
    await show(resultPage);
    await toggle();
    getResult.mockReturnValue(new Promise(() => undefined));
    await accepted();
    await toggle();
    expect(screen.getByText(ACCEPTED)).toBeInTheDocument();
    expectNothingOpen();
  });

  it('uses only what the server says after a new sign-in, as after a reload', async () => {
    await accept();
    resetKit();
    getResult.mockResolvedValue(openResult());
    await show(resultPage);
    expect(screen.getByText('This attempt is still open')).toBeInTheDocument();
    expect(getResult).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another attempt', () => accept(OTHER)],
    ['another account', () => accept(ATTEMPT, 'account-2')],
    [
      'another sign-in',
      () => accept(ATTEMPT, 'account-1', { gone: new AbortController().signal } as never),
    ],
  ])('is not changed by a hand-in for %s', async (_name, acceptOther) => {
    getResult.mockResolvedValue(openResult());
    await show(resultPage);
    await acceptOther();
    await later(0);
    expect(screen.getByText('This attempt is still open')).toBeInTheDocument();
    expect(screen.queryByText(ACCEPTED)).not.toBeInTheDocument();
    expect(getResult).toHaveBeenCalledTimes(1);
  });
});

describe('with no queue (finding 1)', () => {
  it('an attempt page whose older read says open never takes answers', async () => {
    const accepted = await submitThenLeave();
    const load = held();
    delivery.getAttempt.mutate.mockReturnValue(load.promise);
    await show(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await accepted();
    await act(async () => load.resolve(openAttempt()));
    expect(screen.getByText(ACCEPTED)).toBeInTheDocument();
    expectNothingOpen();
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    });
    expect(peekQueue(currentScope() as never, 'account-1', ATTEMPT)).toBeUndefined();
    expect(delivery.saveAnswers.mutate).not.toHaveBeenCalled();
  });

  it('an attempt page that was hidden before its first effects is ended when it is shown', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(openAttempt());
    await show(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    expect(screen.getAllByRole('radio').length).toBeGreaterThan(0);
    await toggle();
    // Its queue is never told about this one: only the accepted fact is known.
    await accept();
    await toggle();
    expectNothingOpen();
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    });
  });
});

describe('Review', () => {
  it('drops its advice when the reply comes after its timeout, and opens the result', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(openAttempt());
    await show(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    const reply = held();
    delivery.submit.mutate.mockReturnValueOnce(reply.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(15_000);
    expect(screen.getByText(/Submit the same revision again/)).toBeInTheDocument();
    await act(async () => reply.resolve(handedIn()));
    expect(screen.getByText(ACCEPTED)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Submit the same revision|could not confirm/);
    expectNothingOpen();
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    });
  });

  it('opened later with an older open read, cannot send another hand-in', async () => {
    await accept();
    delivery.getAttempt.mutate.mockResolvedValue(openAttempt());
    await show(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    expect(screen.getByText(ACCEPTED)).toBeInTheDocument();
    expectNothingOpen();
    expect(delivery.submit.mutate).not.toHaveBeenCalled();
  });
});

describe('My assessments', () => {
  const row = (state: string, id = ATTEMPT) => ({
    ...mineAttempt(id, id === ATTEMPT ? 'Protocol quiz' : 'Other quiz'),
    state,
    endedAt: null,
  });

  it('stops showing only that attempt as open, and reads the list again once', async () => {
    delivery.listMine.query.mockResolvedValueOnce(
      minePage({ attempts: [row('open'), row('open', OTHER)] }),
    );
    await show(<Assessments />);
    const again = held();
    delivery.listMine.query.mockReturnValue(again.promise);
    await accept();
    await later(0);
    expect(screen.getByText(ACCEPTED)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View result of Protocol quiz' })).toHaveAttribute(
      'href',
      `/assessments/${ATTEMPT}/result`,
    );
    expect(screen.queryByRole('link', { name: 'Continue Protocol quiz' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Continue Other quiz' })).toBeInTheDocument();
    expect(delivery.listMine.query).toHaveBeenCalledTimes(2);
    await act(async () =>
      again.resolve(minePage({ attempts: [row('passed'), row('open', OTHER)] })),
    );
    expect(screen.queryByText(ACCEPTED)).not.toBeInTheDocument();
    expect(screen.getByText(/^Passed\./)).toBeInTheDocument();
    expect(delivery.listMine.query).toHaveBeenCalledTimes(2);
  });
});

describe('Start', () => {
  it.each(['resume', 'other_attempt_open'])(
    'does not offer to continue it (%s), and checks again once',
    async (status) => {
      const start = (state: object) => ({
        state,
        serverNow: '2026-12-01T10:00:00.000Z',
        latestAttemptId: ATTEMPT,
        applicationId: null,
        assessment: {
          id: OTHER,
          title: 'Protocol quiz',
          kind: 'quiz',
          instructions: '',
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
      });
      delivery.getStart.mutate.mockResolvedValueOnce(start({ status, attemptId: ATTEMPT }));
      await show(<StartStep params={{ applicationStepId: STEP }} />);
      expect(screen.getByRole('link', { name: /^Continue/ })).toBeInTheDocument();
      const again = held();
      delivery.getStart.mutate.mockReturnValue(again.promise);
      await accept();
      await later(0);
      expect(screen.getByText(ACCEPTED)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /^Continue/ })).toBeNull();
      expect(screen.getByRole('link', { name: 'View result' })).toHaveAttribute(
        'href',
        `/assessments/${ATTEMPT}/result`,
      );
      expect(delivery.getStart.mutate).toHaveBeenCalledTimes(2);
      await act(async () => again.resolve(start({ status: 'blocked', reason: 'result_pending' })));
      expect(screen.getByText(/a result is pending/)).toBeInTheDocument();
      expect(screen.queryByText(ACCEPTED)).not.toBeInTheDocument();
      expect(delivery.getStart.mutate).toHaveBeenCalledTimes(2);
    },
  );
});
