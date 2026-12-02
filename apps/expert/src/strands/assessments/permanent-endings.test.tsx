// @vitest-environment jsdom
/*
 * A permanent ending (every state that is not `open` and not `access_ended`: waiting, passed,
 * not_passed, no_result, cancelled) always counts as the end of the attempt, even when its reply
 * looks older than what the queue knows. A reply that says `access_ended` counts only when it is the
 * newest known, because access can come back. The notice for answers that may not be saved shows
 * once, whatever the order and however many replies come.
 *
 * The queue here has no page open and a save that stopped for good (a final error), so only a
 * reply carrying the end can bring the notice. The queue's last known reply is revision 4 at
 * 10:00:00. "Older" is revision 3, "newer" is revision 5 and "tied" is revision 4 at the same time.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import { acquireQueue } from './attempt-queues';
import ResultPage from './result.page';
import {
  ATTEMPT,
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

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const NOTICE = /Some answers you typed in this tab may not be saved/i;
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, seconds)).toISOString();

const finalError = () =>
  new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status: 400 }), {
      error: {
        message: 'no',
        code: -32003,
        data: { code: 'BAD_REQUEST', httpStatus: 400, reason: 'invalid_input' },
      },
    }),
  });

const ORDER = {
  older: { revision: 3, seconds: 0 },
  newer: { revision: 5, seconds: 10 },
  tied: { revision: 4, seconds: 0 },
} as const;
type Order = keyof typeof ORDER;

const reply = (state: string, order: Order) =>
  progress({
    state,
    endReason: state === 'access_ended' ? 'access_ended' : state === 'open' ? null : 'time_limit',
    revision: ORDER[order].revision,
    serverNow: at(ORDER[order].seconds),
  }) as never;

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.listMine.query.mockResolvedValue(minePage());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** A queue with no page open, whose save has stopped for good. */
async function stopped() {
  save.mockRejectedValue(finalError());
  const acquired = acquireQueue(
    { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
    attemptView({ revision: 4, serverNow: at(0) }) as never,
  );
  if ('refused' in acquired) throw new Error('refused');
  const entry = acquired.entry;
  entry.attach(() => undefined)();
  entry.queue.edit('q1', choices('a'));
  entry.queue.saveSoon();
  await later(0);
  expect(entry.queue.getSnapshot().failure).not.toBeNull();
  return entry;
}

const PERMANENT = ['waiting', 'passed', 'not_passed', 'no_result', 'cancelled'] as const;

describe('Result sees a permanent ending that looks older, with no attempt page open', () => {
  it.each([
    ['older', 3],
    ['newer', 5],
    ['tied', 4],
  ] as const)('shows the notice once, %s', async (_order, revision) => {
    await stopped();
    delivery.getResult.mutate.mockResolvedValue(
      resultView({ next: 'ops' }, { state: 'waiting', revision, serverNow: at(0) }),
    );
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });
});

describe('every permanent state, with several replies', () => {
  const rows = PERMANENT.flatMap((state) =>
    (['older', 'newer', 'tied'] as const).map((order) => [state, order] as const),
  );

  it.each(rows)('%s, %s: one notice', async (state, order) => {
    const entry = await stopped();
    entry.observe(reply(state, order));
    entry.observe(reply(state, order));
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });
});

describe('an older access_ended', () => {
  it('shows no notice', async () => {
    const entry = await stopped();
    entry.observe(reply('access_ended', 'older'));
    renderPage(<Assessments />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('a newer or tied access_ended shows it once', async () => {
    const entry = await stopped();
    entry.observe(reply('access_ended', 'tied'));
    entry.observe(reply('access_ended', 'newer'));
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });
});

describe('after an earlier notice was dismissed', () => {
  async function dismissed() {
    const entry = await stopped();
    entry.observe(reply('access_ended', 'newer'));
    renderPage(<Assessments />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    return entry;
  }

  it('shows a new loss when access returned in normal order (a newer open) and a permanent ending follows', async () => {
    const entry = await dismissed();
    entry.observe(progress({ state: 'open', revision: 6, serverNow: at(20) }) as never);
    entry.queue.edit('q1', choices('b'));
    entry.observe(progress({ state: 'waiting', revision: 7, serverNow: at(30) }) as never);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  // P8's small guard: once a permanent ending is known, a newer-looking `open` cannot start a new
  // beginning, so the old loss is not told again by another ending reply. Written with the guard,
  // so it was not seen failing without it.
  it('does not show the old loss again when a newer-looking open follows a known permanent ending', async () => {
    const entry = await dismissed();
    entry.observe(progress({ state: 'waiting', revision: 3, serverNow: at(0) }) as never);
    entry.observe(progress({ state: 'open', revision: 6, serverNow: at(20) }) as never);
    entry.observe(progress({ state: 'passed', revision: 2, serverNow: at(0) }) as never);
    await later(0);
    expect(screen.queryAllByText(NOTICE)).toHaveLength(0);
  });

  // An accepted edit after Dismiss allows a new notice, even when the `open` that came between did
  // not reset anything because it looked older. Before the edit callback this showed nothing.
  // More cases are in `new-loss.test.tsx`.
  it('shows a new loss after an older open, an edit, and a newer permanent ending', async () => {
    const entry = await dismissed();
    entry.observe(progress({ state: 'open', revision: 3, serverNow: at(0) }) as never);
    entry.queue.edit('q1', choices('b'));
    entry.observe(progress({ state: 'waiting', revision: 7, serverNow: at(30) }) as never);
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });
});
