// @vitest-environment jsdom
/*
 * My assessments and Start can be the first pages to show that an attempt has ended. Each must
 * tell the attempt's queue, so the notice about unsaved answers shows there too. The end is only
 * ever seen through a real page's own reply: no test here calls `entry.observe()`. My assessments
 * has the state in its rows. Start has only the newest attempt's ID, so it reads that attempt's
 * result once, and only if its queue has unsaved answers.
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
import { lostNoticeFor } from './lost-answers';
import { attemptGateKey, gateFor } from './refusal-gate';
import ResultPage from './result.page';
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
const save = delivery.saveAnswers.mutate;
const getResult = delivery.getResult.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const NOTICE = /Some answers you typed in this tab may not be saved/;
const OTHER = '01936f3e-7b1a-7c3d-8e4f-0123456789cd';
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();

const PERMANENT = ['waiting', 'passed', 'not_passed', 'no_result', 'cancelled'] as const;
type State = (typeof PERMANENT)[number] | 'open' | 'access_ended';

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

const row = (state: State, id = ATTEMPT) => ({
  ...mineAttempt(id, 'Protocol quiz'),
  state,
  endedAt: state === 'open' || state === 'access_ended' ? null : '2026-11-01T10:10:00.000Z',
});
const startView = (latestAttemptId: string | null = ATTEMPT) => ({
  state: { status: 'blocked', reason: 'result_pending' },
  serverNow: at(0),
  assessment: null,
  latestAttemptId,
  applicationId: null,
});

/** Each page, and how the server tells it the attempt's state. */
const pages = [
  {
    name: 'My assessments',
    set: (state: State) =>
      delivery.listMine.query.mockResolvedValue(minePage({ attempts: [row(state)] })),
    element: <Assessments />,
  },
  {
    name: 'Start',
    set: (state: State) => {
      delivery.getStart.mutate.mockResolvedValue(startView());
      // Older than what the queue knows: a permanent ending counts all the same.
      getResult.mockResolvedValue(resultView({}, { state, revision: 0, serverNow: at(0) }));
    },
    element: <StartStep params={{ applicationStepId: STEP }} />,
  },
];
type Page = (typeof pages)[number];
async function show(page: Page, state: State) {
  page.set(state);
  renderPage(page.element);
  await later(0);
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

type Reply = (value: unknown) => void;
/** A queue whose attempt page has gone. Its saves wait for the test to answer them. */
function behind(
  view: Record<string, unknown> = {},
  accountId = 'account-1',
  scope = currentScope(),
  attemptId = ATTEMPT,
) {
  const replies: Reply[] = [];
  save.mockImplementation(
    () =>
      new Promise((resolve) => {
        if (replies.length < 40) replies.push(resolve);
      }),
  );
  const acquired = acquireQueue(
    { scope: scope as never, accountId, attemptId, delivery },
    attemptView({ revision: 4, serverNow: at(0), ...view }) as never,
  );
  if ('refused' in acquired) throw new Error('refused');
  const { entry } = acquired;
  entry.attach(() => undefined)();
  return { entry, replies };
}
const stale = () => ({
  outcome: 'stale',
  attempt: progress({ revision: 5, serverNow: at(1), answers: { q1: choices('b') } }),
});
/** An ordinary two-tab conflict that the person has not settled. */
async function conflict(accountId?: string, scope?: ReturnType<typeof currentScope>) {
  const made = behind({}, accountId, scope);
  made.entry.queue.edit('q1', choices('a'));
  made.entry.queue.saveSoon();
  await later(0);
  await act(async () => made.replies[0]!(stale()));
  expect(made.entry.queue.getSnapshot().conflicts).toHaveLength(1);
  return made;
}

/** Due at 10 s and cut off at 15 s. */
const TIMED = { dueAt: at(10), cutoffAt: at(15) };
/**
 * The first save gets no answer, and its retry is running at the cutoff. Nothing is answered, so
 * this is the queue's own timing: sent at 9.9 s, then (in urgent mode) at 12 s and at 14 s.
 */
async function retryAcrossCutoff(edit: () => void) {
  await later(9_900 - performance.now());
  edit();
  await later(0);
  expect(save).toHaveBeenCalledTimes(1);
  await later(15_100 - performance.now());
  expect(save.mock.calls.length).toBeGreaterThan(1);
  const ids = save.mock.calls.map(([input]) => (input as { saveId: string }).saveId);
  expect(new Set(ids).size).toBe(1);
}

describe.each(pages)('the exact late conflict, with $name open', (page) => {
  async function running() {
    const made = behind(TIMED);
    await retryAcrossCutoff(() => {
      made.entry.queue.edit('q1', choices('a'));
      made.entry.queue.saveSoon();
    });
    const snap = made.entry.queue.getSnapshot();
    expect([snap.saving, snap.retrying]).toEqual([true, true]);
    return made;
  }

  it('shows the notice when the end is seen before the late reply', async () => {
    const { entry, replies } = await running();
    await show(page, 'waiting');
    // The save that is running could still confirm the answer.
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    await act(async () => replies.at(-1)!(stale()));
    expect(entry.queue.getSnapshot().conflicts).toHaveLength(1);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('shows the notice when the end is seen after the late reply', async () => {
    const { entry, replies } = await running();
    await act(async () => replies.at(-1)!(stale()));
    expect(entry.queue.getSnapshot().conflicts).toHaveLength(1);
    await show(page, 'waiting');
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });
});

describe('the exact late conflict, with the attempt page showing', () => {
  it.each(['before', 'after'] as const)(
    'shows it, with the end seen %s the reply',
    async (when) => {
      const replies: Reply[] = [];
      save.mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
      delivery.getAttempt.mutate.mockResolvedValue(
        attemptView({ revision: 4, serverNow: at(0), ...TIMED }),
      );
      const ended = resultView({}, { state: 'waiting', revision: 5, serverNow: at(16), ...TIMED });
      let answerEnd: Reply = () => undefined;
      getResult.mockImplementation(() => new Promise((resolve) => (answerEnd = resolve)));
      renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
      await later(0);
      await retryAcrossCutoff(() => {
        fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
        fireEvent.click(screen.getByRole('button', { name: /^Question 1, / }));
      });
      // The page has sent its own end check, and the retry is still running.
      expect(getResult).toHaveBeenCalledTimes(1);
      const { queue } = peekQueue(currentScope() as never, 'account-1', ATTEMPT)!;
      expect(queue.getSnapshot().saving).toBe(true);
      expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
      if (when === 'before') {
        await act(async () => answerEnd(ended));
        expect(screen.getAllByText(NOTICE)).toHaveLength(1);
      }
      await act(async () => replies.at(-1)!(stale()));
      if (when === 'after') {
        expect(queue.getSnapshot().conflicts).toHaveLength(1);
        await act(async () => answerEnd(ended));
      }
      await later(0);
      expect(screen.getAllByText(NOTICE)).toHaveLength(1);
    },
  );
});

describe.each(pages)('an ending first seen on $name', (page) => {
  it.each(PERMANENT)('%s shows the notice for an ordinary conflict', async (state) => {
    await conflict();
    await show(page, state);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it.each(['open', 'access_ended'] as const)('%s changes nothing', async (state) => {
    const { entry } = await conflict();
    await show(page, state);
    await later(5_000);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(entry.queue.getSnapshot().closed).toBeNull();
    // The attempt page still opens, with its answers.
    cleanup();
    delivery.getAttempt.mutate.mockReturnValue(new Promise(() => undefined));
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByRole('radio', { name: 'Red' })).toBeInTheDocument();
  });

  it('shows the notice for a save whose result is not known', async () => {
    const { entry } = behind(TIMED);
    await retryAcrossCutoff(() => {
      entry.queue.edit('q1', choices('a'));
      entry.queue.saveSoon();
    });
    await later(5_000);
    const snap = entry.queue.getSnapshot();
    expect([snap.uncertain, snap.cutoffStopped]).toEqual([true, true]);
    await show(page, 'waiting');
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('shows the notice for an answer that was never sent', async () => {
    const { entry } = behind(TIMED);
    await later(14_800 - performance.now());
    // The pages lock at the deadline. This stands for a lock that came late.
    entry.queue.unlock();
    entry.queue.edit('q1', choices('a'));
    await later(2_000);
    expect(save).not.toHaveBeenCalled();
    await show(page, 'waiting');
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('shows nothing when everything is saved, makes no queue, and Start reads nothing', async () => {
    await show(page, 'waiting');
    expect(peekQueue(currentScope() as never, 'account-1', ATTEMPT)).toBeUndefined();
    cleanup();
    behind();
    await show(page, 'waiting');
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(getResult).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('does not show it again after Dismiss, or send anything', async () => {
    await conflict();
    await show(page, 'waiting');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await later(0);
    cleanup();
    await show(page, 'passed');
    await later(5_000);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('keeps the one notice when Result is opened next, and Dismiss clears it there', async () => {
    await conflict();
    await show(page, 'waiting');
    cleanup();
    getResult.mockResolvedValue(resultView({}, { state: 'waiting', revision: 5 }));
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await later(10_000);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('ends the attempt page when it opens later, even if its own load says open', async () => {
    await conflict();
    await show(page, 'waiting');
    cleanup();
    let load: Reply = () => undefined;
    delivery.getAttempt.mutate.mockReturnValue(new Promise((resolve) => (load = resolve)));
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    // No timer is moved: the first render, with its effects, is enough.
    expect(screen.getByText(/This attempt has ended/)).toBeVisible();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    await act(async () => load(attemptView({ revision: 9, serverNow: at(99) })));
    expect(screen.getByText(/This attempt has ended/)).toBeVisible();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });

  it('leaves the same attempt alone for another account and another sign-in', async () => {
    const otherSignIn = { ...currentScope() };
    const second = await conflict('account-2');
    save.mockReset();
    const third = await conflict('account-1', otherSignIn);
    await show(page, 'waiting');
    await later(5_000);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(lostNoticeFor(currentScope() as never, 'account-2').getSnapshot()).toBe(0);
    expect(lostNoticeFor(otherSignIn as never, 'account-1').getSnapshot()).toBe(0);
    for (const { entry } of [second, third]) {
      // A page that opens on either queue is not told that the attempt has ended.
      const ended = vi.fn();
      entry.attach(() => undefined, ended)();
      expect(ended).not.toHaveBeenCalled();
    }
    expect(getResult).not.toHaveBeenCalled();
  });
});

describe('My assessments', () => {
  it('tells the queue about a row that comes with Load more', async () => {
    await conflict();
    delivery.listMine.query
      .mockResolvedValueOnce(minePage({ attempts: [row('passed', OTHER)], nextCursor: 'next' }))
      .mockResolvedValueOnce(minePage({ attempts: [row('waiting')] }));
    renderPage(<Assessments />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Load more/ }));
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('shows a new loss on another attempt after Dismiss', async () => {
    await conflict();
    const { entry: second, replies } = behind({}, 'account-1', currentScope(), OTHER);
    second.queue.edit('q1', choices('a'));
    second.queue.saveSoon();
    await later(0);
    await act(async () => replies[0]!(stale()));
    delivery.listMine.query.mockResolvedValue(
      minePage({ attempts: [row('waiting'), row('open', OTHER)] }),
    );
    renderPage(<Assessments />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    cleanup();
    delivery.listMine.query.mockResolvedValue(
      minePage({ attempts: [row('waiting'), row('waiting', OTHER)] }),
    );
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('tells the queue when a refresh is the first to show the end', async () => {
    await conflict();
    delivery.listMine.query.mockResolvedValue(minePage({ attempts: [row('open')] }));
    renderPage(
      <Switch>
        <Assessments />
      </Switch>,
    );
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    delivery.listMine.query.mockResolvedValue(minePage({ attempts: [row('no_result')] }));
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('matches an ID written in capital letters', async () => {
    await conflict();
    delivery.listMine.query.mockResolvedValue(
      minePage({ attempts: [row('waiting', ATTEMPT.toUpperCase())] }),
    );
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('does not use a list reply from before the list was refused', async () => {
    await conflict();
    let reply: Reply = () => undefined;
    delivery.listMine.query.mockReturnValue(new Promise((resolve) => (reply = resolve)));
    renderPage(<Assessments />);
    await later(0);
    act(() => {
      gateFor(currentScope() as never, 'account-1', 'mine').refuse(refusal());
    });
    await act(async () => reply(minePage({ attempts: [row('waiting')] })));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe("Start's one read of the newest attempt", () => {
  const open = async () => {
    renderPage(<StartStep params={{ applicationStepId: STEP }} />);
    await later(0);
  };

  it('is sent once, with no retry after a failure. A new visit can try again', async () => {
    await conflict();
    delivery.getStart.mutate.mockResolvedValue(startView());
    getResult.mockRejectedValueOnce(new TypeError('Network unreachable'));
    await open();
    await later(120_000);
    expect(getResult).toHaveBeenCalledTimes(1);
    expect(getResult.mock.calls[0]![0]).toEqual({ attemptId: ATTEMPT });
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    cleanup();
    getResult.mockResolvedValue(resultView({}, { state: 'waiting' }));
    await open();
    expect(getResult).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('matches an ID written in capital letters', async () => {
    await conflict();
    delivery.getStart.mutate.mockResolvedValue(startView(ATTEMPT.toUpperCase()));
    getResult.mockResolvedValue(resultView({}, { state: 'waiting' }));
    await open();
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('clears the queue and shows the notice when it is refused, and Start stays', async () => {
    const { entry } = await conflict();
    delivery.getStart.mutate.mockResolvedValue(startView());
    getResult.mockRejectedValue(refusal());
    await open();
    await later(60_000);
    expect(getResult).toHaveBeenCalledTimes(1);
    expect(entry.queue.getSnapshot().answers).toEqual({});
    expect(peekQueue(currentScope() as never, 'account-1', ATTEMPT)).toBeUndefined();
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
    expect(screen.getByText(/a result is pending/)).toBeInTheDocument();
  });

  it('ignores a reply from before the attempt was refused', async () => {
    await conflict();
    delivery.getStart.mutate.mockResolvedValue(startView());
    let reply: Reply = () => undefined;
    getResult.mockReturnValue(new Promise((resolve) => (reply = resolve)));
    await open();
    expect(getResult).toHaveBeenCalledTimes(1);
    // The refusal clears the queue, and says so once. That would hide what the late reply does, so
    // the gate is opened again for a new queue, which the reply would wrongly end.
    act(() => {
      const gate = gateFor(currentScope() as never, 'account-1', attemptGateKey(ATTEMPT));
      gate.refuse(refusal());
      gate.reopen();
    });
    const { entry } = await conflict();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    await act(async () => reply(resultView({}, { state: 'waiting' })));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(entry.queue.getSnapshot().conflicts).toHaveLength(1);
  });

  it('still counts if the person has left Start, because the ending is permanent', async () => {
    await conflict();
    delivery.getStart.mutate.mockResolvedValue(startView());
    let reply: Reply = () => undefined;
    getResult.mockReturnValue(new Promise((resolve) => (reply = resolve)));
    await open();
    cleanup();
    await act(async () => reply(resultView({}, { state: 'waiting' })));
    expect(lostNoticeFor(currentScope() as never, 'account-1').getSnapshot()).toBe(1);
  });

  describe('with Start closed while the read is on its way', () => {
    async function closed() {
      const made = await conflict();
      delivery.getStart.mutate.mockResolvedValue(startView());
      let reply: Reply = () => undefined;
      let fail: (error: unknown) => void = () => undefined;
      getResult.mockReturnValueOnce(
        new Promise((resolve, reject) => {
          reply = resolve;
          fail = reject;
        }),
      );
      await open();
      expect(getResult).toHaveBeenCalledTimes(1);
      cleanup();
      const raised = () => lostNoticeFor(currentScope() as never, 'account-1').getSnapshot();
      return { ...made, reply: (v: unknown) => reply(v), fail: (e: unknown) => fail(e), raised };
    }
    const gate = () => gateFor(currentScope() as never, 'account-1', attemptGateKey(ATTEMPT));
    const queue = () => peekQueue(currentScope() as never, 'account-1', ATTEMPT);

    it('a refusal, then the reply: the reply is not used', async () => {
      const { reply, raised, entry } = await closed();
      gate().refuse(refusal());
      expect(entry.queue.getSnapshot().answers).toEqual({});
      expect(queue()).toBeUndefined();
      expect(raised()).toBe(1);
      // The cleared queue would hide what the reply does. A new one, after the gate opens again,
      // would be ended by it, and would raise a second notice.
      gate().reopen();
      const { entry: fresh } = await conflict();
      await act(async () => reply(resultView({}, { state: 'waiting' })));
      const ended = vi.fn();
      fresh.attach(() => undefined, ended)();
      expect(ended).not.toHaveBeenCalled();
      expect(raised()).toBe(1);
    });

    it('the reply, then a refusal: one notice, and the queue is cleared', async () => {
      const { reply, raised, entry } = await closed();
      await act(async () => reply(resultView({}, { state: 'waiting' })));
      expect(raised()).toBe(1);
      // A real page for the attempt is refused.
      getResult.mockRejectedValue(refusal());
      renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
      await later(0);
      expect(gate().getSnapshot().refused).toBe(true);
      expect(entry.queue.getSnapshot().answers).toEqual({});
      expect(queue()).toBeUndefined();
      expect(raised()).toBe(1);
      expect(screen.getAllByText(NOTICE)).toHaveLength(1);
    });

    it('the read itself is refused: the queue is cleared, with one notice', async () => {
      const { fail, raised, entry } = await closed();
      await act(async () => fail(refusal()));
      expect(gate().getSnapshot().refused).toBe(true);
      expect(entry.queue.getSnapshot().answers).toEqual({});
      expect(queue()).toBeUndefined();
      expect(raised()).toBe(1);
    });

    it('its reply is not used after the sign-in has ended', async () => {
      const first = currentScope();
      const { reply, entry } = await closed();
      first.ended.abort();
      await act(async () => reply(resultView({}, { state: 'waiting' })));
      expect(lostNoticeFor(first as never, 'account-1').getSnapshot()).toBe(0);
      expect(peekQueue(first as never, 'account-1', ATTEMPT)).toBeUndefined();
      expect(entry.queue.getSnapshot().answers).toEqual({});
    });

    it.each(['open', 'hidden'] as const)(
      'a late ending keeps its one notice with the attempt page %s',
      async (how) => {
        const { reply, raised } = await closed();
        delivery.getAttempt.mutate.mockResolvedValue(
          attemptView({ revision: 5, serverNow: at(1), answers: { q1: choices('b') } }),
        );
        renderPage(
          <Switch>
            <AttemptPage params={{ attemptId: ATTEMPT }} />
          </Switch>,
        );
        await later(0);
        expect(screen.getAllByRole('radio').length).toBeGreaterThan(0);
        const toggle = async () => {
          fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
          await later(0);
        };
        if (how === 'hidden') await toggle();
        navigation.go.mockClear();
        await act(async () => reply(resultView({}, { state: 'waiting' })));
        expect(raised()).toBe(1);
        if (how === 'hidden') {
          // A hidden page never moves the browser. It finds out when it is shown.
          expect(navigation.go).not.toHaveBeenCalled();
          await toggle();
        }
        await later(0);
        expect(screen.getAllByText(NOTICE)).toHaveLength(1);
        expect(screen.getByText(NOTICE)).toBeVisible();
        expect(raised()).toBe(1);
        expect(screen.queryByRole('radio')).not.toBeInTheDocument();
        expect(navigation.go).toHaveBeenCalledWith({
          to: `/assessments/${ATTEMPT}/result`,
          replace: true,
        });
      },
    );
  });

  it('is sent once for a view, however often React runs the effect (Strict Mode)', async () => {
    await conflict();
    // Every request for the view gets the same one, so there is one view.
    const view = startView();
    delivery.getStart.mutate.mockResolvedValue(view);
    getResult.mockResolvedValue(resultView({}, { state: 'waiting' }));
    renderPage(
      <StrictMode>
        <StartStep params={{ applicationStepId: STEP }} />
      </StrictMode>,
    );
    await later(0);
    expect(getResult).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('is not sent again for the same view when Start is hidden and shown while it runs', async () => {
    await conflict();
    delivery.getStart.mutate.mockResolvedValueOnce(startView());
    getResult.mockReturnValue(new Promise(() => undefined));
    renderPage(
      <Switch>
        <StartStep params={{ applicationStepId: STEP }} />
      </Switch>,
    );
    await later(0);
    expect(getResult).toHaveBeenCalledTimes(1);
    // Start asks for a new view when it is shown. Until that comes, it still has the old one.
    let next: Reply = () => undefined;
    delivery.getStart.mutate.mockReturnValue(new Promise((resolve) => (next = resolve)));
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    expect(getResult).toHaveBeenCalledTimes(1);
    getResult.mockResolvedValue(resultView({}, { state: 'waiting' }));
    await act(async () => next(startView()));
    await later(0);
    expect(getResult).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it('is not used after the sign-in has ended, even if Start is still there', async () => {
    const first = currentScope();
    await conflict();
    delivery.getStart.mutate.mockResolvedValue(startView());
    let reply: Reply = () => undefined;
    getResult.mockReturnValue(new Promise((resolve) => (reply = resolve)));
    await open();
    act(() => first.ended.abort());
    await act(async () => reply(resultView({}, { state: 'waiting' })));
    expect(lostNoticeFor(first as never, 'account-1').getSnapshot()).toBe(0);
    expect(peekQueue(first as never, 'account-1', ATTEMPT)).toBeUndefined();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('does not touch another attempt when it is refused', async () => {
    const { entry: other } = behind({}, 'account-1', currentScope(), OTHER);
    other.queue.edit('q1', choices('a'));
    await conflict();
    delivery.getStart.mutate.mockResolvedValue(startView());
    getResult.mockRejectedValue(refusal());
    await open();
    expect(peekQueue(currentScope() as never, 'account-1', ATTEMPT)).toBeUndefined();
    expect(other.queue.getSnapshot().answers['q1']).toEqual(choices('a'));
    const gate = gateFor(currentScope() as never, 'account-1', attemptGateKey(OTHER));
    expect(gate.getSnapshot().refused).toBe(false);
  });
});
