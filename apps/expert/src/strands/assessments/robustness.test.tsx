// @vitest-environment jsdom
/*
 * Hung requests, hidden pages, repeated mounts and stale pages. Everything here uses the real
 * React behaviour (Activity, Strict Mode, timers), with the calls to the server faked.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Activity, StrictMode, useState, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import { acquireQueue } from './attempt-queues';
import { safePath } from './format';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import StartStep from './start-step.page';
import {
  ATTEMPT,
  STEP,
  attemptView,
  choices,
  currentScope,
  mineStep,
  minePage,
  navigation,
  progress,
  renderPage,
  resetKit,
  resultView,
  rpc,
} from './test-kit';
import { Deadline } from './use-countdown';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;

const saved = (
  revision: number,
  answers: Record<string, ReturnType<typeof choices>>,
  over = {},
) => ({
  outcome: 'saved',
  attempt: progress({ revision, answers, savedAt: '2026-12-01T10:42:00.000Z', ...over }),
});
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const never = () => new Promise<never>(() => undefined);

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

async function openAttempt(wrap: (page: ReactElement) => ReactElement = (page) => page) {
  delivery.getAttempt.mutate.mockResolvedValue(attemptView());
  renderPage(wrap(<AttemptPage params={{ attemptId: ATTEMPT }} />));
  await later(0);
}
const red = () => screen.getByRole('radio', { name: 'Red' });
const sendNow = () => fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));

describe('Strict Mode', () => {
  it('mounts twice without losing an answer or sending a save twice', async () => {
    await openAttempt((page) => <StrictMode>{page}</StrictMode>);
    save.mockResolvedValue(saved(1, { q1: choices('a') }));
    fireEvent.click(red());
    await later(800);
    expect(save).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText('Saved', { exact: true }).length).toBeGreaterThan(0);
    expect(red()).toBeChecked();
  });
});

describe('a page the shell hides and shows again', () => {
  function Switch({ children }: { children: ReactNode }) {
    const [mode, setMode] = useState<'visible' | 'hidden'>('visible');
    return (
      <>
        <button onClick={() => setMode(mode === 'visible' ? 'hidden' : 'visible')}>toggle</button>
        <Activity mode={mode}>{children}</Activity>
      </>
    );
  }

  it('keeps the typed answer when the reload on the way back fails', async () => {
    await openAttempt((page) => <Switch>{page}</Switch>);
    save.mockReturnValue(never());
    fireEvent.click(red());
    sendNow();
    await later(0);
    delivery.getAttempt.mutate.mockRejectedValue(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    expect(red()).toBeChecked();
    expect(screen.getByText(/could not refresh this page/i)).toBeInTheDocument();
    expect(screen.queryByText(/All answers saved/)).not.toBeInTheDocument();
  });

  it('never moves the browser while hidden, and does so once it is shown', async () => {
    await openAttempt((page) => <Switch>{page}</Switch>);
    let reply: (value: unknown) => void = () => undefined;
    save.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    fireEvent.click(red());
    sendNow();
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    await act(async () =>
      reply(saved(2, { q1: choices('a') }, { state: 'waiting', endReason: 'handed_in' })),
    );
    await later(0);
    expect(navigation.go).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    });
  });

  it('sends the same save again after a reply lost while hidden', async () => {
    await openAttempt((page) => <Switch>{page}</Switch>);
    save
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(saved(1, { q1: choices('a') }));
    fireEvent.click(red());
    sendNow();
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(1_000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[0]).toEqual(save.mock.calls[0]?.[0]);
  });
});

describe('a request that hangs', () => {
  it('gives up on a hung hand-in and sends the same revision again', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        revision: 7,
        savedAt: '2026-12-01T10:42:00.000Z',
        answers: { q1: choices('a') },
      }),
    );
    delivery.submit.mutate.mockReturnValueOnce(never()).mockReturnValueOnce(never());
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(15_000);
    expect(screen.getByRole('alert')).toHaveTextContent(/safe to repeat/);
    fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(0);
    expect(delivery.submit.mutate.mock.calls.map(([input]) => input)).toEqual([
      { attemptId: ATTEMPT, revision: 7 },
      { attemptId: ATTEMPT, revision: 7 },
    ]);
  });

  it('checks what really happened when a refusal follows a lost hand-in reply', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        revision: 7,
        savedAt: '2026-12-01T10:42:00.000Z',
        answers: { q1: choices('a') },
      }),
    );
    // A refusal that is not a 401, 403 or 404: final, so the page asks what really happened.
    const refusal = new TRPCClientError('refused', {
      cause: new HttpFailure(new Response(null, { status: 400 }), {
        error: {
          message: 'no',
          code: -32600,
          data: { code: 'BAD_REQUEST', httpStatus: 400, reason: 'invalid_input' },
        },
      }),
    });
    delivery.submit.mutate
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(refusal);
    delivery.getResult.mutate.mockResolvedValue(
      resultView({}, { state: 'waiting', endReason: 'handed_in' }),
    );
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Submit revision 7' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hand in' }));
    await later(0);
    // The attempt had closed, so the hand-in did happen. The page does not say it did not.
    expect(delivery.getResult.mutate).toHaveBeenCalled();
    expect(screen.queryByText(/were not handed in/)).not.toBeInTheDocument();
    expect(navigation.go).toHaveBeenCalledWith({
      to: `/assessments/${ATTEMPT}/result`,
      replace: true,
    });
  });

  it('keeps the same Start ID after a start that hangs', async () => {
    delivery.getStart.mutate.mockResolvedValue({
      state: { status: 'ready' },
      serverNow: '2026-12-01T10:00:00.000Z',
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
    delivery.start.mutate.mockReturnValue(never());
    renderPage(<StartStep params={{ applicationStepId: STEP }} />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Start quiz' }));
    await later(15_000);
    expect(screen.getByRole('alert')).toHaveTextContent(/will not start a second attempt/);
    fireEvent.click(screen.getByRole('button', { name: 'Start quiz' }));
    await later(0);
    const [first, second] = delivery.start.mutate.mock.calls.map(([input]) => input);
    expect(second).toEqual(first);
  });

  it('lets Check again be pressed again after a check that hangs', async () => {
    const stalled = resultView(
      { application: { id: 'a', state: 'updating' } },
      { state: 'passed', savedAt: '2026-12-01T10:44:00.000Z', answers: {} },
    );
    delivery.getResult.mutate.mockResolvedValueOnce(stalled).mockReturnValue(never());
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await later(60_000);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await later(15_000);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    const calls = delivery.getResult.mutate.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await later(0);
    expect(delivery.getResult.mutate.mock.calls.length).toBe(calls + 1);
  });
});

describe('the result page', () => {
  it('gives the application update its own minute after marking took a while', async () => {
    const marking = resultView({ next: 'system' }, { state: 'waiting', savedAt: null });
    const updating = resultView(
      { next: 'system', application: { id: 'a', state: 'updating' } },
      { state: 'passed', savedAt: '2026-12-01T10:44:00.000Z', answers: {} },
    );
    delivery.getResult.mutate.mockResolvedValueOnce(marking);
    delivery.getResult.mutate.mockResolvedValue(marking);
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    await later(60_000);
    expect(screen.getByText(/Marking is taking longer than usual/)).toBeInTheDocument();
    delivery.getResult.mutate.mockResolvedValue(updating);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await later(0);
    expect(screen.queryByText(/taking longer/)).not.toBeInTheDocument();
    expect(
      screen.getByText('Your result is saved. Your application is updating.'),
    ).toBeInTheDocument();
    const calls = delivery.getResult.mutate.mock.calls.length;
    await later(2_000);
    expect(delivery.getResult.mutate.mock.calls.length).toBeGreaterThan(calls);
    await later(60_000);
    expect(
      screen.getByText('Your result is saved. Your application is taking longer to update.'),
    ).toBeInTheDocument();
  });

  it('says there are no saved answers rather than claiming none counted', async () => {
    delivery.getResult.mutate.mockResolvedValue(
      resultView(
        { next: 'nobody' },
        { state: 'no_result', savedAt: null, endReason: 'time_limit' },
      ),
    );
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText('No saved answers to show.')).toBeInTheDocument();
    expect(screen.queryByText(/none counted/)).not.toBeInTheDocument();
  });
});

describe('My assessments', () => {
  it('drops a page still on its way when the list is refreshed', async () => {
    let late: (value: unknown) => void = () => undefined;
    delivery.listMine.query
      .mockResolvedValueOnce(minePage({ steps: [mineStep('s1', 'First step')], nextCursor: 'c1' }))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          late = resolve;
        }),
      )
      .mockResolvedValueOnce(minePage({ steps: [mineStep('s9', 'Fresh step')], nextCursor: null }));
    renderPage(<Assessments />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await later(0);
    await act(async () =>
      late(minePage({ steps: [mineStep('s2', 'Stale page')], nextCursor: null })),
    );
    await later(0);
    expect(screen.getByText('Fresh step')).toBeInTheDocument();
    expect(screen.queryByText('Stale page')).not.toBeInTheDocument();
    expect(screen.queryByText('First step')).not.toBeInTheDocument();
  });

  it('does not call the list empty while more pages exist', async () => {
    delivery.listMine.query.mockResolvedValue(minePage({ nextCursor: 'c1' }));
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getByText(/Nothing to do in what has loaded so far/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Your attempts' })).toBeInTheDocument();
    expect(screen.queryByText('You have no assessments yet')).not.toBeInTheDocument();
  });
});

describe('Review and answers held in memory', () => {
  it('will not hand in while answers typed earlier are not saved, then shows them once saved', async () => {
    const view = attemptView({ revision: 0 });
    delivery.getAttempt.mutate.mockResolvedValue(view);
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      view as never,
    );
    if ('refused' in acquired) throw new Error('queue refused');
    const { queue } = acquired.entry;
    const detach = acquired.entry.attach(() => undefined);
    queue.edit('q1', choices('a'));
    detach();
    renderPage(<ReviewPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByRole('alert')).toHaveTextContent(
      /still being saved|answers that may not be saved yet/,
    );
    expect(screen.getByRole('button', { name: 'Submit revision 0' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    const reads = delivery.getAttempt.mutate.mock.calls.length;
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({
        revision: 1,
        savedAt: '2026-12-01T10:42:00.000Z',
        answers: { q1: choices('a') },
      }),
    );
    save.mockResolvedValue(saved(1, { q1: choices('a') }));
    await later(1_000);
    expect(delivery.getAttempt.mutate.mock.calls.length).toBeGreaterThan(reads);
    expect(screen.getByRole('button', { name: 'Submit revision 1' })).toBeEnabled();
  });
});

describe('the clock after the computer sleeps', () => {
  it('is corrected by the next reply, because only a faster reply can move it on', () => {
    let mono = 0;
    const deadline = new Deadline(() => mono);
    const sample = (seconds: number, due: number) => ({
      serverNow: new Date(Date.UTC(2026, 11, 1, 10, 0, seconds)).toISOString(),
      dueAt: new Date(Date.UTC(2026, 11, 1, 10, 0, due)).toISOString(),
      cutoffAt: new Date(Date.UTC(2026, 11, 1, 10, 0, due + 5)).toISOString(),
    });
    deadline.observe(sample(0, 600));
    // The computer slept for ten minutes. The monotonic clock stood still.
    mono += 1_000;
    expect(deadline.remainingMs()).toBe(599_000);
    deadline.observe(sample(601, 600));
    expect(deadline.remainingMs()).toBe(0);
  });
});

describe('Start paths from the server', () => {
  const id = '01936f3e-7b1a-7c3d-8e4f-0123456789ab';
  it.each([
    `/assessments/start/step/${id}`,
    `/assessments/start/project/${id}/${id}`,
    `/assessments/start/project/${id}/${id}?consentKind=offer&consentId=${id}`,
  ])('accepts %s', (path) => {
    expect(safePath(path)).toBe(path);
  });
  it.each([
    '/.//evil.com',
    '//evil.com',
    'https://evil.example/',
    '/assessments/start/step/abc',
    `/assessments/start/step/${id}/../x`,
    `/assessments/start/step/${id}?next=https://evil.example`,
    `/assessments/start/project/${id}/${id}?consentKind=other&consentId=${id}`,
    '',
    null,
  ])('refuses %s', (path) => {
    expect(safePath(path)).toBeNull();
  });
});

describe('the unload warning', () => {
  it('is off again once the queue is gone', async () => {
    await openAttempt();
    save.mockReturnValue(never());
    fireEvent.click(red());
    sendNow();
    const warns = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(warns()).toBe(true);
    await act(async () => currentScope().ended.abort());
    expect(warns()).toBe(false);
  });
});
