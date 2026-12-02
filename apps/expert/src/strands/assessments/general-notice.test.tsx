// @vitest-environment jsdom
/*
 * One general notice, on every assessment page, for answers that may not be saved. It never says
 * which attempt, which answers, or how many. It stays until the person chooses Dismiss on a page
 * they can see. Dismiss clears only what was shown: a problem that happens later shows again. It
 * is kept in memory for one sign-in and one tab, and ends with the sign-in.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Activity, StrictMode, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import { acquireQueue, peekQueue } from './attempt-queues';
import { dismissLostAnswers, lostNoticeFor, noteLostAnswers } from './lost-answers';
import ResultPage from './result.page';
import ReviewPage from './review.page';
import StartProject from './start-project.page';
import StartStep from './start-step.page';
import {
  ATTEMPT,
  STEP,
  attemptView,
  choices,
  currentScope,
  minePage,
  progress,
  renderPage,
  resetKit,
  resultView,
  rpc,
} from './test-kit';

const search = vi.hoisted(() => ({ value: '' }));
vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => ({
  ...(await import('./test-kit')).reactRouterMock(),
  useLocation: () => search.value,
}));
vi.mock('./start-step.practice', () => ({
  PracticeStart: () => <p>Project practice</p>,
  validPracticeId: (value: unknown) => typeof value === 'string',
}));

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const NOTICE = /may not be saved/i;
const ANNOUNCED = /notice about unsaved answers/i;
const ID = '01936f3e-7b1a-7c3d-8e4f-0123456789ad';
const OTHER = '01936f3e-7b1a-7c3d-8e4f-0123456789cc';

function failure(status: number, code: string, reason: string) {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
}
const forbidden = () => failure(403, 'FORBIDDEN', 'wrong_site');

beforeEach(() => {
  resetKit();
  search.value = `?consentKind=offer&consentId=${ID}`;
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const view = () =>
  attemptView({ revision: 4, savedAt: '2026-12-01T10:42:00.000Z', answers: { q1: choices('b') } });

/** Answers typed on an attempt page whose save is on its way. The attempt page has gone. */
function unsavedBehind(attemptId = ATTEMPT) {
  const acquired = acquireQueue(
    { scope: currentScope() as never, accountId: 'account-1', attemptId, delivery },
    view() as never,
  );
  if ('refused' in acquired) throw new Error('refused');
  let reply: (value: unknown) => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  save.mockReturnValue(
    new Promise((resolve, reject) => {
      reply = resolve;
      fail = reject;
    }),
  );
  const detach = acquired.entry.attach(() => undefined);
  acquired.entry.queue.edit('q1', choices('a'));
  acquired.entry.queue.saveSoon();
  detach();
  return { entry: acquired.entry, queue: acquired.entry.queue, reply, fail };
}

function deferredSave() {
  let resolve: (value: unknown) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const pages: Array<[string, () => ReactNode]> = [
  ['My assessments', () => <Assessments />],
  ['Start step', () => <StartStep params={{ applicationStepId: STEP }} />],
  ['Start project', () => <StartProject params={{ projectId: OTHER, assessmentId: ID }} />],
  ['attempt', () => <AttemptPage params={{ attemptId: ATTEMPT }} />],
  ['Review', () => <ReviewPage params={{ attemptId: ATTEMPT }} />],
  ['Result', () => <ResultPage params={{ attemptId: ATTEMPT }} />],
];

function mockReads() {
  delivery.listMine.query.mockResolvedValue(minePage());
  delivery.getStart.mutate.mockResolvedValue({
    state: { status: 'ready' },
    serverNow: '2026-12-01T10:00:00.000Z',
    assessment: null,
    latestAttemptId: null,
    applicationId: null,
  });
  delivery.getAttempt.mutate.mockResolvedValue(view());
  delivery.getResult.mutate.mockResolvedValue(resultView({ next: 'nobody' }, { state: 'passed' }));
}

/** A refusal arrives after the attempt page has gone: the answers are cleared at once. */
async function clearedBehind(attemptId = ATTEMPT) {
  const behind = unsavedBehind(attemptId);
  await act(async () => behind.fail(forbidden()));
  await later(0);
  expect(behind.queue.getSnapshot().answers).toEqual({});
}

describe('the general notice', () => {
  it.each(pages)('is on %s, and says nothing private', async (_name, page) => {
    mockReads();
    await clearedBehind();
    renderPage(<>{page()}</>);
    await later(0);
    const notice = screen.getByText(NOTICE);
    expect(notice).toBeInTheDocument();
    for (const private_ of [ATTEMPT, 'Protocol quiz', 'Red', 'Apple', 'account-1']) {
      expect(notice.parentElement).not.toHaveTextContent(private_);
    }
  });

  it.each([
    ['attempt', (id: string) => <AttemptPage params={{ attemptId: id }} />],
    ['Review', (id: string) => <ReviewPage params={{ attemptId: id }} />],
    ['Result', (id: string) => <ResultPage params={{ attemptId: id }} />],
  ])('is on the %s page even when its link is not a valid ID (N7)', async (_name, page) => {
    mockReads();
    await clearedBehind();
    renderPage(<>{page('nope')}</>);
    await later(0);
    expect(screen.getByText(/The link is not valid/)).toBeInTheDocument();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  it('is on My assessments even when its own list was refused', async () => {
    mockReads();
    delivery.listMine.query.mockRejectedValue(forbidden());
    await clearedBehind();
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('shows at once on a page that is already open, without a reload', async () => {
    mockReads();
    renderPage(<Assessments />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    await clearedBehind();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  it('stays when the person moves between pages, until they choose Dismiss', async () => {
    mockReads();
    await clearedBehind();
    for (const [, page] of pages) {
      renderPage(<>{page()}</>);
      await later(0);
      expect(screen.getByText(NOTICE)).toBeInTheDocument();
      cleanup();
    }
    renderPage(<Assessments />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    cleanup();
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('shows once for several attempts, with nothing about which', async () => {
    mockReads();
    await clearedBehind(ATTEMPT);
    await clearedBehind(OTHER);
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(1);
  });

  // Checked after effects have run. The first visible frame is checked in the real shell, in
  // `shell.test.tsx`.
  it('is there when a page that was hidden when the notice was raised is shown again', async () => {
    mockReads();
    function Switch({ children }: { children: ReactNode }) {
      const [mode, setMode] = useState<'visible' | 'hidden'>('visible');
      return (
        <>
          <button onClick={() => setMode(mode === 'visible' ? 'hidden' : 'visible')}>toggle</button>
          <Activity mode={mode}>{children}</Activity>
        </>
      );
    }
    renderPage(
      <Switch>
        <Assessments />
      </Switch>,
    );
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    await clearedBehind();
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  it('shows once under Strict Mode, and a render or an effect does not dismiss it', async () => {
    mockReads();
    await clearedBehind();
    renderPage(
      <StrictMode>
        <AttemptPage params={{ attemptId: ATTEMPT }} />
      </StrictMode>,
    );
    await later(5_000);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  // Dismissing with Enter and with Space, using real key presses, is in dismiss-focus.test.tsx.
  // A test here that only called a click would not show that the keyboard works.

  it('shows again for a problem that happens after Dismiss', async () => {
    mockReads();
    await clearedBehind();
    renderPage(<Assessments />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    await clearedBehind(OTHER);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  it('is announced once, without moving focus, not again on another page, and again for a new problem', async () => {
    mockReads();
    renderPage(<Assessments />);
    await later(0);
    const before = document.activeElement;
    await clearedBehind();
    expect(screen.getByTestId('lost-announcement')).toHaveTextContent(ANNOUNCED);
    expect(document.activeElement).toBe(before);
    cleanup();
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByTestId('lost-announcement')).toBeEmptyDOMElement();
    await clearedBehind(OTHER);
    expect(screen.getByTestId('lost-announcement')).toHaveTextContent(ANNOUNCED);
  });

  it('is gone when the sign-in ends, and a late problem from the old sign-in does not bring it back', async () => {
    mockReads();
    const behind = unsavedBehind();
    const old = currentScope();
    resetKit();
    mockReads();
    await act(async () => behind.fail(forbidden()));
    noteLostAnswers(old as never, 'account-1');
    // The old sign-in's own count did not move either, as well as the new one showing nothing.
    expect(lostNoticeFor(old as never, 'account-1').getSnapshot()).toBe(0);
    renderPage(<Assessments />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe('the notice store', () => {
  const scope = () => ({ gone: new AbortController().signal }) as never;

  it('is separate for each tab (each sign-in scope)', () => {
    const one = scope();
    const two = scope();
    noteLostAnswers(one, 'a');
    expect(lostNoticeFor(one, 'a').getSnapshot()).toBeGreaterThan(0);
    expect(lostNoticeFor(two, 'a').getSnapshot()).toBe(0);
  });

  it('is separate for each account', () => {
    const one = scope();
    noteLostAnswers(one, 'a');
    expect(lostNoticeFor(one, 'b').getSnapshot()).toBe(0);
  });

  it('Dismiss clears only what was shown, however many times it is clicked', () => {
    const one = scope();
    noteLostAnswers(one, 'a');
    const shown = lostNoticeFor(one, 'a').getSnapshot();
    noteLostAnswers(one, 'a');
    dismissLostAnswers(one, 'a', shown);
    dismissLostAnswers(one, 'a', shown);
    expect(lostNoticeFor(one, 'a').getSnapshot()).toBeGreaterThan(0);
    dismissLostAnswers(one, 'a', lostNoticeFor(one, 'a').getSnapshot());
    expect(lostNoticeFor(one, 'a').getSnapshot()).toBe(0);
  });

  it('shows nothing for a problem raised on a sign-in that has already ended', () => {
    const ended = new AbortController();
    ended.abort();
    const gone = { gone: ended.signal } as never;
    noteLostAnswers(gone, 'a');
    expect(lostNoticeFor(gone, 'a').getSnapshot()).toBe(0);
  });

  it('keeps a notice dismissed when an older number is dismissed late', () => {
    const one = scope();
    noteLostAnswers(one, 'a');
    noteLostAnswers(one, 'a');
    dismissLostAnswers(one, 'a', 2);
    dismissLostAnswers(one, 'a', 1);
    expect(lostNoticeFor(one, 'a').getSnapshot()).toBe(0);
  });

  it('shows a problem raised after a dismiss of a number higher than any raised', () => {
    const one = scope();
    noteLostAnswers(one, 'a');
    dismissLostAnswers(one, 'a', 99);
    noteLostAnswers(one, 'a');
    expect(lostNoticeFor(one, 'a').getSnapshot()).toBeGreaterThan(0);
  });

  // This only checks the type of what the store returns. That the store keeps nothing but a
  // counter is a matter for code review of `lost-answers.ts`, not something this test shows.
  it('returns only a number', () => {
    const one = scope();
    noteLostAnswers(one, 'a');
    expect(typeof lostNoticeFor(one, 'a').getSnapshot()).toBe('number');
  });
});

describe('when answers may not be saved', () => {
  it('does not show it for a save whose lost reply later confirms it, before any refusal', async () => {
    mockReads();
    // The first send's reply is lost (it fails with no answer). Its retry is confirmed.
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      view() as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    save.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      outcome: 'saved',
      attempt: progress({ revision: 5, answers: { q1: choices('a') } }),
    });
    acquired.entry.attach(() => undefined)();
    acquired.entry.queue.edit('q1', choices('a'));
    acquired.entry.queue.saveSoon();
    await later(0);
    expect(acquired.entry.queue.getSnapshot().uncertain).toBe(true);
    await later(1_500);
    expect(acquired.entry.queue.getSnapshot().dirty).toBe(false);
    // A refusal after that finds nothing unsaved.
    delivery.getAttempt.mutate.mockRejectedValue(forbidden());
    peekQueue(currentScope() as never, 'account-1', ATTEMPT)?.queue.wipe();
    renderPage(<Assessments />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('shows it when a refusal comes while the save is still unconfirmed', async () => {
    mockReads();
    await clearedBehind();
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByText(NOTICE)).not.toHaveTextContent(/were not saved|was not saved/i);
  });

  it('does not bring the answers back, or a dismissed notice, when the old reply turns up late', async () => {
    mockReads();
    // Send 1 times out and is sent again. Send 2 is refused. Then send 1's reply turns up late.
    const first = deferredSave();
    const second = deferredSave();
    save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      view() as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    acquired.entry.attach(() => undefined)();
    acquired.entry.queue.edit('q1', choices('a'));
    acquired.entry.queue.saveSoon();
    await later(16_500);
    expect(save).toHaveBeenCalledTimes(2);
    await act(async () => second.reject(forbidden()));
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await act(async () =>
      first.resolve({
        outcome: 'saved',
        attempt: progress({ revision: 5, answers: { q1: choices('a') } }),
      }),
    );
    await later(0);
    expect(acquired.entry.queue.getSnapshot().answers).toEqual({});
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe('an attempt that ends while its page is closed', () => {
  const closing = (answers: Record<string, ReturnType<typeof choices>>) => ({
    outcome: 'closed',
    attempt: progress({
      state: 'waiting',
      endReason: 'time_limit',
      revision: 5,
      savedAt: '2026-12-01T10:44:00.000Z',
      answers,
    }) as never,
  });
  const open = [
    ['My assessments', () => <Assessments />],
    ['Review', () => <ReviewPage params={{ attemptId: ATTEMPT }} />],
    ['Result', () => <ResultPage params={{ attemptId: ATTEMPT }} />],
  ] as const;

  it.each(open)('shows the notice when the queue closes while %s is open', async (_name, page) => {
    mockReads();
    const behind = unsavedBehind();
    renderPage(<>{page()}</>);
    await later(0);
    await act(async () => behind.reply(closing({})));
    await later(0);
    // The page that was open when the queue closed shows it at once. Checked before Result is
    // opened, so that Result's own reading of the attempt cannot be what shows it.
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    cleanup();
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  // The `!closed` check in `wipe` and the once-only guard in the queue entry hide each other here,
  // so this does not prove either one. `save-queue.uncertain.test.ts` tests the `!closed` check.
  it('still gives exactly one notice when that closed queue is then wiped', async () => {
    mockReads();
    const behind = unsavedBehind();
    await act(async () => behind.reply(closing({})));
    await later(0);
    behind.queue.wipe();
    await later(0);
    expect(lostNoticeFor(currentScope() as never, 'account-1').getSnapshot()).toBe(1);
  });

  /** A queue with two answers where this tab changes question 1 and its save is on its way. */
  function twoQuestions() {
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
      attemptView({
        revision: 4,
        answers: { q1: choices('b'), q2: choices('c') },
      }) as never,
    );
    if ('refused' in acquired) throw new Error('refused');
    let reply: (value: unknown) => void = () => undefined;
    save.mockReturnValue(new Promise((resolve) => (reply = resolve)));
    acquired.entry.attach(() => undefined)();
    acquired.entry.queue.edit('q1', choices('a'));
    acquired.entry.queue.saveSoon();
    return { entry: acquired.entry, reply: (value: unknown) => reply(value) };
  }

  it('shows nothing when another tab changed a question this tab never touched (N10)', async () => {
    mockReads();
    const { entry, reply } = twoQuestions();
    // Another tab changed question 2 and saved the same answer for question 1. The closing reply
    // confirms question 1, and question 2 is what the other tab saved.
    await act(async () => reply(closing({ q1: choices('a'), q2: choices('d') })));
    await later(0);
    expect(entry.queue.getSnapshot().dirty).toBe(false);
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('still shows the notice for an answer this tab changed that the closing reply does not confirm (N10)', async () => {
    mockReads();
    const { reply } = twoQuestions();
    await act(async () => reply(closing({ q1: choices('b'), q2: choices('d') })));
    await later(0);
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  it('shows it after the closed queue is removed', async () => {
    mockReads();
    const behind = unsavedBehind();
    await act(async () => behind.reply(closing({})));
    behind.entry.remove();
    expect(peekQueue(currentScope() as never, 'account-1', ATTEMPT)).toBeUndefined();
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  it('shows nothing when the closing reply confirms every answer', async () => {
    mockReads();
    const behind = unsavedBehind();
    await act(async () => behind.reply(closing({ q1: choices('a') })));
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('shows it once, and a late end from the page does not bring a dismissed notice back', async () => {
    mockReads();
    const behind = unsavedBehind();
    await act(async () => behind.reply(closing({})));
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    behind.entry.end();
    behind.entry.observe(closing({}).attempt);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('waits for an uncertain save when the end is first seen another way, and does not claim it failed', async () => {
    mockReads();
    const behind = unsavedBehind();
    behind.entry.observe(closing({}).attempt);
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    // The save is still on its way and may yet confirm everything.
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    await act(async () => behind.reply(closing({})));
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByText(NOTICE)).not.toHaveTextContent(/failed|were not saved|was not saved/i);
  });

  it('shows nothing when the save that was unconfirmed then confirms everything', async () => {
    mockReads();
    const behind = unsavedBehind();
    behind.entry.observe(closing({}).attempt);
    await act(async () => behind.reply(closing({ q1: choices('a') })));
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('shows it when the save is finally refused after the end was seen', async () => {
    mockReads();
    const behind = unsavedBehind();
    behind.entry.observe(closing({}).attempt);
    await act(async () => behind.fail(failure(400, 'BAD_REQUEST', 'invalid_input')));
    await later(0);
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });
});
