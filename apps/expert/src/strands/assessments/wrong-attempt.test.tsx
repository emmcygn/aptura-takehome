// @vitest-environment jsdom
/*
 * Every read, save, Submit and result must be about the attempt that was asked for. A reply about
 * another one is an error: nothing in it is shown, saved, counted or used to end anything. The API
 * needs its own proof that it never sends one.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AttemptPage from './attempt.page';
import { peekQueue } from './attempt-queues';
import { handInMaybe } from './hand-in';
import { lostNoticeFor } from './lost-answers';
import { attemptGateKey, gateFor } from './refusal-gate';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import StartStep from './start-step.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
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
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const OTHER = '01936f3e-7b1a-7c3d-8e4f-0123456789cd';
const SAFE = /Something went wrong\. Please try again\./;
const at = (seconds: number) =>
  new Date(Date.parse('2026-12-01T10:00:00.000Z') + seconds * 1_000).toISOString();

const registered = () => peekQueue(currentScope() as never, 'account-1', ATTEMPT);
const notices = () => lostNoticeFor(currentScope() as never, 'account-1').getSnapshot();

type Over = Parameters<typeof progress>[0];
const wrongProgress = (over: Over = {}) => ({
  ...progress({ revision: 99, savedAt: at(0), ...over }),
  attemptId: OTHER,
});
const wrongView = (over: Over = {}) => ({
  ...attemptView(),
  title: 'Another quiz',
  progress: wrongProgress(over),
});
const wrongResult = (over: Over = {}) => ({
  ...resultView({ title: 'Another quiz', feedback: 'Private feedback' }),
  attempt: wrongProgress({ state: 'passed', ...over }),
});

/** Nothing from the wrong reply is anywhere. */
function expectUnused() {
  expect(document.body.textContent).not.toMatch(/Another quiz|Private feedback|revision 99/);
  expect(document.body.textContent).not.toContain(OTHER);
  expect(peekQueue(currentScope() as never, 'account-1', OTHER)).toBeUndefined();
  for (const id of [ATTEMPT, OTHER]) {
    const gate = gateFor(currentScope() as never, 'account-1', attemptGateKey(id));
    expect(gate.getSnapshot().refused).toBe(false);
  }
  expect(navigation.go).not.toHaveBeenCalled();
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

describe('a first load', () => {
  it.each([
    ['the attempt page', <AttemptPage params={{ attemptId: ATTEMPT }} />],
    ['Review', <ReviewPage params={{ attemptId: ATTEMPT }} />],
    ['Result', <ResultPage params={{ attemptId: ATTEMPT }} />],
  ])('%s shows only a safe error, makes no queue, and can try again', async (_name, page) => {
    delivery.getAttempt.mutate.mockResolvedValueOnce(wrongView({ state: 'passed' }));
    delivery.getResult.mutate.mockResolvedValueOnce(wrongResult());
    renderPage(page);
    await later(0);
    expect(screen.getByText(SAFE)).toBeInTheDocument();
    expectUnused();
    expect(registered()).toBeUndefined();

    delivery.getAttempt.mutate.mockResolvedValue(attemptView({ revision: 2 }));
    delivery.getResult.mutate.mockResolvedValue(resultView());
    click('Try again');
    await later(0);
    expect(screen.getAllByText('Protocol quiz').length).toBeGreaterThan(0);
  });

  it('treats capital and small letters in the ID as the same', async () => {
    delivery.getAttempt.mutate.mockResolvedValue({
      ...attemptView(),
      progress: { ...progress(), attemptId: ATTEMPT.toUpperCase() },
    });
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText('Protocol quiz')).toBeInTheDocument();
  });
});

describe('a save', () => {
  it.each(['saved', 'stale', 'closed', 'access_ended'])(
    'keeps the answer unsaved after a "%s" reply, and sends the same save again',
    async (outcome) => {
      delivery.getAttempt.mutate.mockResolvedValue(attemptView({ revision: 2 }));
      const save = delivery.saveAnswers.mutate;
      save.mockResolvedValueOnce({
        outcome,
        attempt: wrongProgress({
          state: outcome === 'closed' ? 'passed' : 'open',
          answers: { q1: choices('b') },
        }),
      });
      save.mockReturnValue(new Promise(() => undefined));
      renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
      await later(0);
      fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
      await later(800);
      const snap = registered()!.queue.getSnapshot();
      expect(snap).toMatchObject({ revision: 2, dirty: true, closed: null, uncertain: true });
      expect(snap.answers['q1']).toEqual(choices('a'));
      expect(snap.conflicts).toEqual([]);
      expectUnused();
      expect(notices()).toBe(0);
      await later(1_000);
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1]![0]).toEqual(save.mock.calls[0]![0]);
    },
  );
});

describe('Submit', () => {
  const openReview = async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({ revision: 7, answers: { q1: choices('b') } }),
    );
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
  };

  it.each(['submitted', 'stale', 'closed', 'access_ended'])(
    'is not confirmed by a "%s" reply, and still counts as one that may go through',
    async (outcome) => {
      await openReview();
      delivery.submit.mutate.mockResolvedValue({
        outcome,
        attempt: wrongProgress({ state: 'passed' }),
      });
      click('Submit revision 7');
      click('Hand in');
      await later(0);
      expect(screen.getByRole('alert')).toHaveTextContent(
        'We could not confirm whether your answers were handed in.',
      );
      expect(screen.getByRole('button', { name: 'Submit revision 7' })).toBeInTheDocument();
      expect(handInMaybe(currentScope() as never, 'account-1', ATTEMPT)).toBe(true);
      expect(handInMaybe(currentScope() as never, 'account-1', OTHER)).toBe(false);
      expectUnused();
    },
  );
});

describe('a check in the background', () => {
  it("Review's check after the cutoff ignores it and asks again", async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({ serverNow: at(10), dueAt: at(0), cutoffAt: at(5) }),
    );
    delivery.getResult.mutate.mockResolvedValue(wrongResult());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(delivery.getResult.mutate).toHaveBeenCalledTimes(1);
    expectUnused();
    await later(2_000);
    expect(delivery.getResult.mutate).toHaveBeenCalledTimes(2);
    expectUnused();
  });

  it("Result's check keeps what is on the page", async () => {
    delivery.getResult.mutate.mockResolvedValueOnce(resultView({ next: 'system' }));
    delivery.getResult.mutate.mockResolvedValue(wrongResult());
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await later(2_000);
    expect(delivery.getResult.mutate).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Waiting for your result')).toBeInTheDocument();
    expectUnused();
  });

  it("the attempt page's refresh does not end the attempt or change its time", async () => {
    const timed = { serverNow: at(0), dueAt: at(600), cutoffAt: at(605) };
    delivery.getAttempt.mutate.mockResolvedValueOnce(attemptView({ revision: 2, ...timed }));
    delivery.getAttempt.mutate.mockResolvedValue(
      wrongView({ state: 'passed', serverNow: at(30), dueAt: at(6_000), cutoffAt: at(6_005) }),
    );
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await later(30_000);
    expect(delivery.getAttempt.mutate).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('timer')).toHaveTextContent('Time left 9:30');
    expect(registered()!.current()).toMatchObject({ state: 'open', revision: 2 });
    expectUnused();
  });

  it("Start's read does not end either attempt", async () => {
    delivery.getAttempt.mutate.mockResolvedValue(attemptView());
    delivery.saveAnswers.mutate.mockReturnValue(new Promise(() => undefined));
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    await later(800);
    const entry = registered()!;
    cleanup();
    delivery.getStart.mutate.mockResolvedValue({
      state: { status: 'blocked', reason: 'result_pending' },
      serverNow: at(0),
      assessment: null,
      latestAttemptId: ATTEMPT,
      applicationId: null,
    });
    delivery.getResult.mutate.mockResolvedValue(wrongResult());
    renderPage(<StartStep params={{ applicationStepId: STEP }} />);
    await later(0);
    expect(delivery.getResult.mutate).toHaveBeenCalledTimes(1);
    const ended = vi.fn();
    entry.attach(() => undefined, ended)();
    expect(ended).not.toHaveBeenCalled();
    expectUnused();
  });
});
