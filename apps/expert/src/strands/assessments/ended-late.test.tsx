// @vitest-environment jsdom
/*
 * The end of an attempt can be seen after the save has already failed, given up, or run into a
 * conflict that nothing will settle. The notice must show then too, once. It must not show while a
 * save can still confirm the answers, or when nothing is unsaved. Result tells the queue about the
 * end it sees, without making a queue or treating anything as saved.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Activity, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { acquireQueue, peekQueue } from './attempt-queues';
import ResultPage from './result.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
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
const NOTICE = /may not be saved/i;

function failure(status: number, code: string, reason: string) {
  return new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
}

beforeEach(() => {
  resetKit();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  // The attempt ended after the queue's last known revision (4), so this is the newest reply.
  delivery.getResult.mutate.mockResolvedValue(
    resultView({ next: 'ops' }, { state: 'waiting', revision: 5 }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const view = () =>
  attemptView({ revision: 4, savedAt: '2026-12-01T10:42:00.000Z', answers: { q1: choices('b') } });
const ended = () =>
  progress({
    state: 'waiting',
    endReason: 'time_limit',
    revision: 5,
    savedAt: '2026-12-01T10:44:00.000Z',
    answers: {},
  }) as never;

/** A queue whose page has gone. `typed` says how its save is going. */
function behind(typed: 'pending' | 'offline' | 'final' | 'none' = 'pending') {
  const acquired = acquireQueue(
    { scope: currentScope() as never, accountId: 'account-1', attemptId: ATTEMPT, delivery },
    view() as never,
  );
  if ('refused' in acquired) throw new Error('refused');
  const entry = acquired.entry;
  let reply: (value: unknown) => void = () => undefined;
  if (typed === 'pending') {
    save.mockReturnValue(new Promise((resolve) => (reply = resolve)));
  } else if (typed === 'offline') save.mockRejectedValue(new Error('offline'));
  else if (typed === 'final') save.mockRejectedValue(failure(400, 'BAD_REQUEST', 'invalid_input'));
  const detach = entry.attach(() => undefined);
  if (typed !== 'none') {
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
  }
  detach();
  return { entry, reply: (value: unknown) => reply(value) };
}

describe('the end is seen after the save has already stopped', () => {
  it('shows the notice when the save had a final failure before the end was seen', async () => {
    const { entry } = behind('final');
    await later(0);
    expect(entry.queue.getSnapshot().failure).not.toBeNull();
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    // Result's own first load is what sees the end, long after the failure.
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  it('shows it when the save had given up before the end was seen', async () => {
    const { entry } = behind('offline');
    await later(900_000);
    expect(entry.queue.getSnapshot().gaveUp).toBe(true);
    entry.observe(ended());
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });

  it('shows it for a conflict nothing will settle, when the person goes straight to Result', async () => {
    const { entry, reply } = behind('pending');
    await act(async () =>
      reply({
        outcome: 'stale',
        attempt: progress({ revision: 5, answers: { q1: choices('c') } }),
      }),
    );
    await later(0);
    expect(entry.queue.getSnapshot().conflicts).toHaveLength(1);
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });
});

describe('nothing is said while the answers can still be confirmed', () => {
  it('a save that is on its way', async () => {
    behind('pending');
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('a save that is waiting to be tried again', async () => {
    const { entry } = behind('offline');
    await later(1_500);
    expect(entry.queue.getSnapshot().retrying).toBe(true);
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('an edit that has not been sent yet', async () => {
    const { entry } = behind('none');
    entry.attach(() => undefined)();
    save.mockReturnValue(new Promise(() => undefined));
    entry.queue.edit('q1', choices('a'));
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('nothing unsaved at all', async () => {
    behind('none');
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe('Result tells the queue, and nothing more', () => {
  it('does not make a queue for an attempt that has none', async () => {
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(peekQueue(currentScope() as never, 'account-1', ATTEMPT)).toBeUndefined();
  });

  it('does not treat its reply as a save of the answers (an edit that was never sent stays unsaved)', async () => {
    // A save is running, so `adoptServer` would not apply anyway. Here the edit has not been sent,
    // and Result's reply carries the same answer. The edit must still count as unsaved.
    const { entry } = behind('none');
    save.mockReturnValue(new Promise(() => undefined));
    entry.attach(() => undefined)();
    entry.queue.edit('q1', choices('a'));
    delivery.getResult.mutate.mockResolvedValue(
      resultView(
        { next: 'ops' },
        { state: 'open', endReason: null, revision: 5, answers: { q1: choices('a') } },
      ),
    );
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(entry.queue.getSnapshot().dirty).toBe(true);
    expect(entry.queue.getSnapshot().status['q1']).not.toBe('saved');
    expect(entry.queue.getSnapshot().answers).toEqual({ q1: choices('a') });
  });

  it('says it once, and a late event does not bring it back after Dismiss', async () => {
    const { entry } = behind('final');
    await later(0);
    renderPage(<ResultPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    entry.observe(ended());
    entry.end();
    await later(30_000);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe('a closed queue removed while its page is hidden', () => {
  it('still shows the notice when the page comes back', async () => {
    function Switch({ children }: { children: ReactNode }) {
      const [mode, setMode] = useState<'visible' | 'hidden'>('visible');
      return (
        <>
          <button onClick={() => setMode(mode === 'visible' ? 'hidden' : 'visible')}>toggle</button>
          <Activity mode={mode}>{children}</Activity>
        </>
      );
    }
    const { entry, reply } = behind('pending');
    renderPage(
      <Switch>
        <ResultPage params={{ attemptId: ATTEMPT }} />
      </Switch>,
    );
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    await act(async () => reply({ outcome: 'closed', attempt: ended() }));
    entry.remove();
    expect(peekQueue(currentScope() as never, 'account-1', ATTEMPT)).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    await later(0);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });
});
