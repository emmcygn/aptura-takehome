// @vitest-environment jsdom
/*
 * A new loss after an earlier notice was dismissed. An accepted change to an answer is a new reason
 * to tell the person if it is lost, so after Dismiss an edit allows one new notice, whichever way
 * the loss comes: a reply that says the attempt ended, a permanent ending (even one whose reply
 * looked older), a refusal, a wipe. Typing alone shows nothing, an edit that changes nothing
 * allows nothing, and one entry's edit never changes another entry's notice.
 *
 * Every case follows through to the real text on the page.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import Assessments from './assessments.page';
import AttemptPage from './attempt.page';
import { acquireQueue } from './attempt-queues';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  minePage,
  progress,
  renderPage,
  resetKit,
  rpc,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const save = delivery.saveAnswers.mutate;
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const NOTICE = /Some answers you typed in this tab may not be saved/i;
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, seconds)).toISOString();
const OTHER = '01936f3e-7b1a-7c3d-8e4f-0123456789ff';

const httpError = (status: number, code: string, reason: string) =>
  new TRPCClientError('no', {
    cause: new HttpFailure(new Response(null, { status }), {
      error: { message: 'no', code: -32003, data: { code, httpStatus: status, reason } },
    }),
  });
const finalError = () => httpError(400, 'BAD_REQUEST', 'invalid_input');

const state = (name: string, revision: number, seconds: number) =>
  progress({
    state: name,
    endReason: name === 'open' ? null : name === 'access_ended' ? 'access_ended' : 'time_limit',
    revision,
    serverNow: at(seconds),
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

function entryFor(attemptId: string, accountId = 'account-1') {
  const acquired = acquireQueue(
    { scope: currentScope() as never, accountId, attemptId, delivery },
    attemptView({ revision: 4, serverNow: at(0) }) as never,
  );
  if ('refused' in acquired) throw new Error('refused');
  acquired.entry.attach(() => undefined)();
  return acquired.entry;
}

/** A queue with no page open whose save stopped for good, with one answer typed. */
async function stopped(attemptId = ATTEMPT) {
  save.mockRejectedValue(finalError());
  const entry = entryFor(attemptId);
  entry.queue.edit('q1', choices('a'));
  entry.queue.saveSoon();
  await later(0);
  expect(entry.queue.getSnapshot().failure).not.toBeNull();
  return entry;
}

const count = () => screen.queryAllByText(NOTICE).length;

/** The first notice has shown and been dismissed. */
async function dismissed(first: 'access_ended' | 'waiting' = 'access_ended') {
  const entry = await stopped();
  entry.observe(state(first, 5, 10));
  renderPage(<Assessments />);
  await later(0);
  expect(count()).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  await later(500);
  expect(count()).toBe(0);
  return entry;
}

describe('after Dismiss, an accepted edit allows a new notice', () => {
  // These work on the queue entry directly, with no attempt page: a queue whose save stopped for
  // good (a final error) is edited with a direct call, which the real page would not allow. The
  // real attempt page is in `new-loss.page.test.tsx`.
  it('entry only, after a final error: an edit, then a reply for the next load says access_ended', async () => {
    const entry = await dismissed();
    entry.queue.edit('q1', choices('b'));
    entry.observe(state('access_ended', 7, 30));
    await later(0);
    expect(count()).toBe(1);
  });

  it('entry only, after a final error: an edit, then Try again whose save says access_ended', async () => {
    const entry = await dismissed();
    entry.queue.edit('q1', choices('b'));
    save.mockReset();
    save.mockResolvedValue({ outcome: 'access_ended', attempt: state('access_ended', 7, 30) });
    entry.queue.retryNow();
    await later(0);
    expect(entry.queue.getSnapshot().closed).not.toBeNull();
    expect(count()).toBe(1);
  });

  it('an older open, then an edit, then a newer waiting', async () => {
    const entry = await dismissed();
    entry.observe(state('open', 3, 0));
    entry.queue.edit('q1', choices('b'));
    entry.observe(state('waiting', 7, 30));
    await later(0);
    expect(count()).toBe(1);
  });

  it.each(['waiting', 'passed', 'not_passed', 'no_result', 'cancelled'] as const)(
    'a permanent ending, %s, after the edit',
    async (name) => {
      const entry = await dismissed();
      entry.queue.edit('q1', choices('b'));
      entry.observe(state(name, 7, 30));
      entry.observe(state(name, 8, 40));
      await later(0);
      expect(count()).toBe(1);
    },
  );

  it('a permanent ending known before the edit, seen in a reply that looked older, shows at once when saving has stopped', async () => {
    const entry = await stopped();
    entry.observe(state('waiting', 3, 0));
    renderPage(<Assessments />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await later(500);
    entry.queue.edit('q1', choices('b'));
    await later(0);
    expect(count()).toBe(1);
  });

  it('entry only, with a save still running: no notice until the queue is wiped by a direct call', async () => {
    save.mockReturnValue(new Promise(() => undefined));
    const entry = entryFor(ATTEMPT);
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await later(0);
    entry.observe(state('waiting', 3, 0));
    entry.queue.edit('q1', choices('b'));
    await later(0);
    renderPage(<Assessments />);
    await later(0);
    // A save is still running, so something can still confirm the answers.
    expect(count()).toBe(0);
    entry.queue.wipe();
    await later(0);
    expect(count()).toBe(1);
  });

  it('a wipe', async () => {
    const entry = await dismissed();
    entry.queue.edit('q1', choices('b'));
    entry.queue.wipe();
    await later(0);
    expect(count()).toBe(1);
  });

  it.each([
    [401, 'UNAUTHORIZED', 'signed_out'],
    [403, 'FORBIDDEN', 'wrong_site'],
    [404, 'NOT_FOUND', 'not_found'],
  ] as const)('a current %i from a save', async (status, code, reason) => {
    const entry = await dismissed();
    entry.queue.edit('q1', choices('b'));
    save.mockReset();
    save.mockRejectedValue(httpError(status, code, reason));
    entry.queue.retryNow();
    await later(0);
    expect(count()).toBe(1);
  });

  it('entry only, a direct wipe of the queue (which is what the sign-in ending does)', async () => {
    const entry = await dismissed();
    entry.queue.edit('q1', choices('b'));
    // The scope's own signal is aborted by the shell when the sign-in ends: the queue wipes.
    entry.queue.wipe();
    await later(0);
    expect(count()).toBe(1);
  });
});

describe('real text for the rest of the cases', () => {
  it('a save that fails for good after a known permanent ending: nothing while it runs, one notice when it fails', async () => {
    let fail: (error: unknown) => void = () => undefined;
    save.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    const entry = entryFor(ATTEMPT);
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    await later(0);
    // The ending is known, in a reply that looked older. The person types something else.
    entry.observe(state('waiting', 3, 0));
    entry.queue.edit('q1', choices('b'));
    await later(0);
    renderPage(<Assessments />);
    await later(0);
    expect(count()).toBe(0);
    // The running save fails for good.
    await act(async () => fail(finalError()));
    await later(0);
    expect(count()).toBe(1);
  });

  it('the real sign-in signal ending with an unsaved edit on the real page clears the page, and the new sign-in has no old notice', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(attemptView({ revision: 4, serverNow: at(0) }));
    save.mockReturnValue(new Promise(() => undefined));
    renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await later(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
    await later(900);
    expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
    // The sign-in ends: the scope's own signal aborts, as the shell does.
    currentScope().ended.abort();
    await later(0);
    // Nothing private is left on the page. The closed gate's fixed words replace all of it, so it
    // no longer says that answers may not be saved. Refused access still does, in its own notice.
    expect(document.body.textContent ?? '').not.toMatch(/Pick one colour|Protocol quiz|Red|Blue/);
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.getByText('Your session has ended')).toBeVisible();
    expect(screen.getByText('Sign in again to carry on.')).toBeVisible();
    // The existing rule: once the sign-in has ended, no notice is kept for it, so it cannot be shown
    // to the next person (`noteLostAnswers` ignores an ended sign-in).
    expect(count()).toBe(0);
    // The next sign-in starts clean.
    cleanup();
    resetKit();
    delivery.listMine.query.mockResolvedValue(minePage());
    renderPage(<Assessments />);
    await later(0);
    expect(count()).toBe(0);
  });

  describe('both conflict choices, on the real page', () => {
    const stale = () =>
      Promise.resolve({
        outcome: 'stale',
        attempt: progress({ revision: 5, answers: { q1: choices('b') }, serverNow: at(1) }),
      });

    async function conflict() {
      delivery.getAttempt.mutate.mockResolvedValue(attemptView({ revision: 4, serverNow: at(0) }));
      save.mockImplementationOnce(stale);
      renderPage(<AttemptPage params={{ attemptId: ATTEMPT }} />);
      await later(0);
      fireEvent.click(screen.getByRole('radio', { name: 'Red' }));
      await later(900);
      expect(screen.getByRole('button', { name: 'Keep my answer for question 1' })).toBeVisible();
    }

    it('Use saved takes the saved answer, and a permanent ending after it shows no notice, because nothing is unsaved', async () => {
      await conflict();
      fireEvent.click(screen.getByRole('button', { name: 'Use saved answer for question 1' }));
      await later(0);
      expect(screen.getByRole('radio', { name: 'Blue' })).toBeChecked();
      currentScope();
      const entry = (await import('./attempt-queues')).peekQueue(
        currentScope() as never,
        'account-1',
        ATTEMPT,
      )!;
      entry.observe(state('waiting', 7, 30));
      await later(0);
      expect(count()).toBe(0);
    });

    it('Keep mine keeps the answer and sends it again from the latest revision', async () => {
      await conflict();
      save.mockResolvedValueOnce({
        outcome: 'saved',
        attempt: progress({ revision: 6, answers: { q1: choices('a') }, serverNow: at(2) }),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Keep my answer for question 1' }));
      await later(1_000);
      expect(screen.getByRole('radio', { name: 'Red' })).toBeChecked();
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1]?.[0]).toMatchObject({ baseRevision: 5 });
      expect(count()).toBe(0);
    });
  });
});

describe('nothing new, nothing shown', () => {
  it('typing alone, with no ending seen again, shows nothing', async () => {
    const entry = await dismissed();
    entry.queue.edit('q1', choices('b'));
    await later(0);
    expect(count()).toBe(0);
  });

  it('an edit that changes nothing allows nothing', async () => {
    const entry = await dismissed('waiting');
    entry.queue.edit('q1', choices('a'));
    entry.observe(state('waiting', 9, 50));
    await later(0);
    expect(count()).toBe(0);
  });

  it('shows one notice for several edits before one end reply', async () => {
    const entry = await dismissed();
    entry.queue.edit('q1', choices('b'));
    entry.queue.edit('q1', choices('c'));
    entry.queue.edit('q1', choices('a'));
    entry.observe(state('waiting', 7, 30));
    entry.observe(state('waiting', 8, 31));
    await later(0);
    expect(count()).toBe(1);
  });

  it('keeps one notice when an edit is made while it is showing', async () => {
    const entry = await stopped();
    entry.observe(state('waiting', 5, 10));
    renderPage(<Assessments />);
    await later(0);
    expect(count()).toBe(1);
    entry.queue.edit('q1', choices('b'));
    entry.observe(state('waiting', 6, 20));
    await later(0);
    expect(count()).toBe(1);
  });

  it('an edit during the wait after Dismiss still allows a new notice afterwards', async () => {
    const entry = await stopped();
    entry.observe(state('waiting', 5, 10));
    renderPage(<Assessments />);
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    // Inside the 400 ms hold after Dismiss.
    await later(100);
    entry.queue.edit('q1', choices('b'));
    entry.observe(state('waiting', 6, 20));
    await later(500);
    expect(count()).toBe(1);
  });

  it('another attempt’s edit does not change this one’s notice', async () => {
    const entry = await dismissed();
    const other = entryFor(OTHER);
    other.queue.edit('q1', choices('b'));
    await later(0);
    expect(count()).toBe(0);
    // And this attempt's own state is untouched: still no new loss without a new change.
    entry.observe(state('waiting', 9, 50));
    await later(0);
    expect(count()).toBe(0);
  });

  it('another account’s edit does not change this one’s notice', async () => {
    const entry = await dismissed();
    const other = entryFor(ATTEMPT, 'account-2');
    other.queue.edit('q1', choices('b'));
    other.observe(state('waiting', 9, 50));
    await later(0);
    expect(count()).toBe(0);
    entry.observe(state('waiting', 9, 50));
    await later(0);
    expect(count()).toBe(0);
  });
});
