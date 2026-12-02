// @vitest-environment jsdom
/*
 * The real attempt page, shown and hidden (the shell hides a page without unmounting it) and
 * remounted, after the time limit has passed, with a save that never settles; and `online` events.
 * It must not send saves each time it is shown, and `online` sends at most once a second for the
 * queue, whichever page is showing. The mock stops answering after a fixed number of calls, every
 * run has a fixed number of steps, and the checks are on the total number of sends and on the gap
 * between every two sends.
 *
 * These tests were written after the fix, so they were not seen failing on the old code. The same
 * behaviour is shown failing on the old code at queue-entry level, in `attempt-queues.loops.test.tsx`.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { Activity, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AttemptPage from './attempt.page';
import { ATTEMPT, attemptView, renderPage, resetKit, resultView, rpc } from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const START = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
const times: number[] = [];
const gaps = () => times.slice(1).map((time, i) => time - (times[i] ?? 0));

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
  fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
  await later(0);
};

beforeEach(() => {
  resetKit();
  times.length = 0;
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  // The cutoff is a long way off, so this is the time between the time limit and the cutoff.
  delivery.getAttempt.mutate.mockResolvedValue(
    attemptView({ revision: 4, serverNow: at(0), dueAt: at(10), cutoffAt: at(100_000) }),
  );
  delivery.getResult.mutate.mockResolvedValue(
    resultView({}, { state: 'open', revision: 4, serverNow: at(0) }),
  );
  save.mockImplementation(() => {
    times.push(Date.now());
    return times.length > 60
      ? new Promise(() => undefined)
      : Promise.reject(new TypeError('Network unreachable'));
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function openWithUnsavedAnswer(withSwitch = true) {
  const page = <AttemptPage params={{ attemptId: ATTEMPT }} />;
  renderPage(withSwitch ? <Switch>{page}</Switch> : page);
  await later(0);
  fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
  await later(900);
}

describe('showing and hiding the page after the time limit', () => {
  it('does not send a save, reset a wait or reset the retry limit each time it is shown', async () => {
    await openWithUnsavedAnswer();
    await later(11_000);
    const before = times.length;
    for (let i = 0; i < 8; i += 1) {
      await toggle();
      await toggle();
      await later(50);
    }
    // Each show would have sent at once and cleared the wait. Eight of them add at most what the
    // normal waits allow in that time (a few hundred ms), and never more than one.
    expect(times.length - before).toBeLessThanOrEqual(2);
    await later(600_000);
    expect(times.length).toBeLessThanOrEqual(20);
    expect(gaps().filter((gap) => gap < 400).length).toBeLessThanOrEqual(2);
  });

  it('does not send a save each time it is mounted again', async () => {
    await openWithUnsavedAnswer(false);
    await later(11_000);
    const before = times.length;
    for (let i = 0; i < 5; i += 1) {
      cleanup();
      renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
      await later(50);
    }
    expect(times.length - before).toBeLessThanOrEqual(2);
    await later(600_000);
    expect(times.length).toBeLessThanOrEqual(20);
  });
});

describe('online events and the cutoff', () => {
  // The server answers "saved" with another answer every time, so after a while saving has stopped
  // and no timer sends anything: only an `online` event can. The mock stops after a fixed number
  // of calls.
  beforeEach(() => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({ revision: 4, serverNow: at(0), dueAt: at(100), cutoffAt: at(110) }),
    );
    save.mockImplementation(() => {
      times.push(Date.now());
      if (times.length > 80) return new Promise(() => undefined);
      return Promise.resolve({
        outcome: 'saved',
        attempt: {
          attemptId: ATTEMPT,
          state: 'open',
          endReason: null,
          revision: 4 + times.length,
          savedAt: at(0),
          answers: { q1: { type: 'choices', optionIds: ['b'] } },
          serverNow: at(0),
          dueAt: at(100),
          cutoffAt: at(110),
        },
      });
    });
  });
  const online = () => fireEvent(window, new Event('online'));

  it('lets one event send one save before the cutoff, and none after it', async () => {
    await openWithUnsavedAnswer(false);
    await later(50_000);
    expect(
      screen.getByText(/We stopped trying automatically/, { selector: 'p:not([role])' }),
    ).toBeTruthy();
    // Just before the cutoff, after the time limit and the final send have done their part.
    await later(55_000);
    let n = times.length;
    online();
    await later(0);
    expect(times.length - n).toBe(1);
    await later(3_600);
    // About 109.5 s: past the one-second gap, just before the cutoff at 110 s.
    n = times.length;
    online();
    await later(0);
    expect(times.length - n).toBe(1);
    // Another event 0.3 s later is queued for 110.5 s, after the cutoff: it must not send.
    await later(300);
    n = times.length;
    online();
    // Small steps, so the page renders between them as it does in a browser.
    for (let step = 0; step < 20; step += 1) await later(100);
    expect(times.length - n).toBe(0);
    // After the cutoff: nothing, whichever event comes.
    online();
    await later(5_000);
    online();
    await later(5_000);
    expect(times.length - n).toBe(0);
  });
});

describe('online events', () => {
  async function waiting() {
    await openWithUnsavedAnswer();
    // The first send was lost: the page is waiting to try again.
    expect(times.length).toBeGreaterThanOrEqual(1);
  }

  it('send at most once a second, whatever the page does', async () => {
    await waiting();
    const before = times.length;
    for (let i = 0; i < 20; i += 1) {
      fireEvent(window, new Event('online'));
      await later(50);
    }
    // 20 events in one second: one send at once and one delayed send, at most.
    expect(times.length - before).toBeLessThanOrEqual(2);
    for (let i = 0; i < 10; i += 1) {
      fireEvent(window, new Event('online'));
      await later(100);
    }
    expect(
      gaps()
        .slice(before - 1)
        .filter((gap) => gap < 50).length,
    ).toBeLessThanOrEqual(0);
  });

  // The tests that used to be here allowed "at most one" extra send while the normal retry could
  // still send. They are replaced by the ones below, where saving has stopped, no retry is waiting,
  // and only an `online` event can send, so the exact answer is known.
});

describe('the one-second gap between online saves, on the real page', () => {
  // The server answers "saved" with another answer every time, so saving stops with no retry
  // waiting, and only an `online` event can send. The mock stops after a fixed number of calls.
  beforeEach(() => {
    delivery.getAttempt.mutate.mockResolvedValue(
      attemptView({ revision: 4, serverNow: at(0), dueAt: at(100_000), cutoffAt: at(100_100) }),
    );
    save.mockImplementation(() => {
      times.push(Date.now());
      if (times.length > 80) return new Promise(() => undefined);
      return Promise.resolve({
        outcome: 'saved',
        attempt: {
          attemptId: ATTEMPT,
          state: 'open',
          endReason: null,
          revision: 4 + times.length,
          savedAt: at(0),
          answers: { q1: { type: 'choices', optionIds: ['b'] } },
          serverNow: at(0),
          dueAt: at(100_000),
          cutoffAt: at(100_100),
        },
      });
    });
  });
  const online = () => fireEvent(window, new Event('online'));

  async function stoppedAndTried(withSwitch: boolean) {
    await openWithUnsavedAnswer(withSwitch);
    // Long enough for the follow-up waits (1, 2, 4, 8, 15 seconds) to run out.
    for (let step = 0; step < 12; step += 1) await later(10_000);
    const stopped = times.length;
    // One event: one save.
    online();
    await later(0);
    expect(times.length).toBe(stopped + 1);
    return { stopped, first: times[stopped]! };
  }

  /** At 999 ms nothing, at 1,000 ms one delayed save, at 1,001 ms nothing more. */
  async function theSecondPasses(stopped: number, first: number) {
    await later(699);
    expect(times.length).toBe(stopped + 1);
    await later(1);
    expect(times.length).toBe(stopped + 2);
    expect(times[stopped + 1]! - first).toBe(1_000);
    await later(1);
    expect(times.length).toBe(stopped + 2);
    // No new event: nothing, however long it waits.
    await later(120_000);
    expect(times.length).toBe(stopped + 2);
  }

  it('a page hidden and shown: the next event, 300 ms later, gets one delayed save at 1,000 ms', async () => {
    const { stopped, first } = await stoppedAndTried(true);
    await later(300);
    await toggle();
    await toggle();
    online();
    await theSecondPasses(stopped, first);
  });

  it('a page closed and opened again on the same queue: the same times', async () => {
    const { stopped, first } = await stoppedAndTried(false);
    await later(300);
    cleanup();
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    online();
    await theSecondPasses(stopped, first);
  });

  it('a page hidden before the delayed save is due: nothing at 999, 1,000 or 1,001 ms, or later, and a hidden page ignores new events', async () => {
    const { stopped, first } = await stoppedAndTried(true);
    await later(300);
    online();
    await later(100);
    await toggle();
    await later(499);
    expect(times.length).toBe(stopped + 1);
    await later(1);
    expect(times.length).toBe(stopped + 1);
    await later(1);
    expect(times.length).toBe(stopped + 1);
    // Events while it is hidden are ignored too.
    online();
    await later(5_000);
    online();
    await later(120_000);
    expect(times.length).toBe(stopped + 1);
    expect(first).toBe(times[stopped]);
  });

  it('a page closed before the delayed save is due: nothing at any of those times, or later', async () => {
    const { stopped } = await stoppedAndTried(false);
    await later(300);
    online();
    await later(100);
    cleanup();
    await later(499);
    expect(times.length).toBe(stopped + 1);
    await later(1);
    expect(times.length).toBe(stopped + 1);
    await later(1);
    expect(times.length).toBe(stopped + 1);
    online();
    await later(120_000);
    expect(times.length).toBe(stopped + 1);
  });
});
