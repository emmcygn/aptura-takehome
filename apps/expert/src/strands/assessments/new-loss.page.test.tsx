// @vitest-environment jsdom
/*
 * A new loss after Dismiss, through the real attempt page. The answer is typed on the real page,
 * its normal retries give up without a final error, the page is closed, and the queue is told
 * the attempt's access ended: the notice shows, with its text, and is dismissed (and its 400 ms
 * wait passes). The real attempt page is then opened again while its new load is still waiting,
 * and the person changes their answer there. Then the new load, or the new save, says
 * `access_ended` first, and the other one arrives later. At the end the real Result page opens.
 * Each time there is exactly one new notice, and the old one never comes back.
 *
 * These tests were written after the fix for the missing notice, so they were not seen failing
 * on the old behaviour. The entry-level tests in `new-loss.test.tsx` were.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { Activity, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import { peekQueue } from './attempt-queues';
import ResultPage from './result.page';
import {
  ATTEMPT,
  attemptView,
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
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
const count = () => screen.queryAllByText(NOTICE).length;

const ended = (revision: number, seconds: number) =>
  progress({
    state: 'access_ended',
    endReason: 'access_ended',
    revision,
    serverNow: at(seconds),
  }) as never;

function Switch({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<'visible' | 'hidden'>('visible');
  return (
    <>
      <button onClick={() => setMode(mode === 'visible' ? 'hidden' : 'visible')}>toggle</button>
      <Activity mode={mode}>{children}</Activity>
    </>
  );
}

function held<T>() {
  let release: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => (release = resolve));
  return { promise, release };
}

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  delivery.listMine.query.mockResolvedValue(minePage());
  delivery.getAttempt.mutate.mockResolvedValue(attemptView({ revision: 4, serverNow: at(0) }));
  // Every save is lost, with a hard stop on the number of calls: no final error.
  save.mockImplementation(() =>
    save.mock.calls.length > 60
      ? new Promise(() => undefined)
      : Promise.reject(new TypeError('Network unreachable')),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Types an answer on the real page, lets its normal retries give up, and closes the page. */
async function typedAndGivenUp() {
  renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
  await later(900);
  for (let step = 0; step < 12; step += 1) await later(30_000);
  const queue = peekQueue(currentScope() as never, 'account-1', ATTEMPT)!;
  expect(queue.queue.getSnapshot().gaveUp).toBe(true);
  expect(queue.queue.getSnapshot().failure).toBeNull();
  cleanup();
  return queue;
}

/** The queue is told access ended. The notice shows, and is dismissed. */
async function firstNoticeDismissed(entry: NonNullable<ReturnType<typeof peekQueue>>) {
  entry.observe(ended(5, 10));
  renderPage(<Assessments />);
  await later(0);
  expect(count()).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  // The notice stays out of the way for its 400 ms wait, and is gone after it.
  await later(500);
  expect(count()).toBe(0);
  cleanup();
}

type Before = 'nothing' | 'hidden and shown' | 'closed and reopened';

/** Opens the real attempt page again, with its new load still waiting. */
async function reopen(before: Before) {
  const load = held<unknown>();
  delivery.getAttempt.mutate.mockImplementation(() => load.promise as never);
  const page = <AttemptPage params={{ attemptId: ATTEMPT }} />;
  renderPage(before === 'hidden and shown' ? <Switch>{page}</Switch> : page);
  await later(0);
  if (before === 'hidden and shown') {
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
  }
  if (before === 'closed and reopened') {
    cleanup();
    renderPage(page);
    await later(0);
  }
  // The held answers are on the page and it can be changed while the new load is on its way.
  expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'Blue' })).toBeEnabled();
  fireEvent.click(screen.getByRole('radio', { name: 'Blue' }));
  expect(screen.getByRole('radio', { name: 'Blue' })).toBeChecked();
  // Typing alone shows nothing.
  expect(count()).toBe(0);
  return load;
}

async function resultPageShowsOne() {
  cleanup();
  delivery.getResult.mutate.mockResolvedValue(
    resultView({ next: 'ops' }, { state: 'waiting', revision: 9, serverNow: at(60) }),
  );
  renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
  await later(0);
  // Exactly one: the new loss. The old one does not come back.
  expect(count()).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  await later(500);
  expect(count()).toBe(0);
}

describe.each(['nothing', 'hidden and shown', 'closed and reopened'] as const)(
  'the attempt page reopened after %s',
  (before) => {
    it('the new load says access_ended first, the new save later', async () => {
      const entry = await typedAndGivenUp();
      await firstNoticeDismissed(entry);
      const load = await reopen(before);
      load.release(attemptView({ state: 'access_ended', revision: 7, serverNow: at(30) }));
      await later(0);
      expect(count()).toBe(1);
      // The new save, later, also says so. Nothing new is added.
      save.mockReset();
      save.mockResolvedValue({ outcome: 'access_ended', attempt: ended(8, 40) });
      const again = screen.queryByRole('button', { name: /Try saving again/ });
      if (again) fireEvent.click(again);
      await later(1_000);
      expect(count()).toBe(1);
      await resultPageShowsOne();
    });

    it('the new save says access_ended first, the new load later', async () => {
      const entry = await typedAndGivenUp();
      await firstNoticeDismissed(entry);
      const load = await reopen(before);
      save.mockReset();
      save.mockResolvedValue({ outcome: 'access_ended', attempt: ended(8, 40) });
      // The edit's own pause passes and the save goes out and comes back.
      await later(1_000);
      expect(count()).toBe(1);
      load.release(attemptView({ state: 'access_ended', revision: 9, serverNow: at(50) }));
      await later(0);
      expect(count()).toBe(1);
      await resultPageShowsOne();
    });
  },
);
