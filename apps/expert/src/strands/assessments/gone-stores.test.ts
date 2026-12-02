// @vitest-environment jsdom
/*
 * Everything these pages keep outside React, when a sign-in ends (`scope.gone`). Each store must
 * empty itself at once, whether or not a page is showing, and nothing that arrives later may fill
 * it again. No page is rendered here, so no page effect can be what clears a store. Each check
 * runs while `gone` is still firing, in a listener added after the store's own, so a store that
 * cleared itself only later would fail. Clearing must not send a request.
 *
 * A queue that has been let go of no longer listens, so it must already be empty by then.
 */
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import { acquireQueue, peekQueue, type QueueEntry } from './attempt-queues';
import { sendGuarded, type Guard } from './delivery-api';
import { beginHandIn, handInFor, handInMaybe, handInUnsure } from './hand-in';
import {
  claimAnnouncement,
  dismissLostAnswers,
  lostNoticeFor,
  noteLostAnswers,
} from './lost-answers';
import { gateFor } from './refusal-gate';
import { ATTEMPT, attemptView, choices, progress } from './test-kit';

const ACCOUNT = 'account-1';
const idOf = (n: number) => `01936f3e-7b1a-7c3d-8e4f-0123456789${n.toString().padStart(2, '0')}`;

function signIn() {
  const ended = new AbortController();
  return { scope: { gone: ended.signal } as never, end: () => ended.abort(), gone: ended.signal };
}
type SignIn = ReturnType<typeof signIn>;

/** Ends the sign-in, and reads something while `gone` is still firing, after the stores heard it. */
function readWhileEnding<T>({ gone, end }: SignIn, read: () => T): T {
  const seen: T[] = [];
  gone.addEventListener('abort', () => seen.push(read()));
  end();
  expect(seen).toHaveLength(1);
  return seen[0]!;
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

const save = vi.fn();
const delivery = { saveAnswers: { mutate: save } } as never;

function makeQueue({ scope }: SignIn, attemptId = ATTEMPT): QueueEntry {
  const view = attemptView({
    revision: 4,
    savedAt: '2026-12-01T10:42:00.000Z',
    answers: { q1: choices('b') },
  });
  const acquired = acquireQueue({ scope, accountId: ACCOUNT, attemptId, delivery }, view as never);
  if ('refused' in acquired) throw new Error(acquired.refused);
  return acquired.entry;
}

/** Everything in a queue and its entry that could hold an answer, a question or a title. */
function held(entry: QueueEntry) {
  const { answers, conflicts, status, closed } = entry.queue.getSnapshot();
  return JSON.stringify([answers, conflicts, status, closed, entry.view, entry.current()]);
}
const PRIVATE = /optionIds|Protocol quiz|Pick one colour|"q1"/;

beforeEach(() => {
  vi.useFakeTimers();
  save.mockReset();
  save.mockReturnValue(new Promise(() => undefined));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a queue in use, with no page showing it', () => {
  it('is empty while the sign-in is still ending. Its save is cancelled, and no timer is left', async () => {
    const user = signIn();
    const entry = makeQueue(user);
    entry.attach(() => undefined)();
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    entry.queue.edit('q2', { type: 'choices', optionIds: ['c'] });
    expect(held(entry)).toMatch(PRIVATE);
    expect(save).toHaveBeenCalledTimes(1);
    const signal = (save.mock.calls[0]![1] as { signal: AbortSignal }).signal;

    const seen = readWhileEnding(user, () => ({
      held: held(entry),
      cancelled: signal.aborted,
      timers: vi.getTimerCount(),
      found: peekQueue(user.scope, ACCOUNT, ATTEMPT),
    }));
    expect(seen.held).not.toMatch(PRIVATE);
    expect(seen).toMatchObject({ cancelled: true, timers: 0, found: undefined });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(save).toHaveBeenCalledTimes(1);
    // Nothing can be made for a sign-in that has ended.
    expect(
      acquireQueue(
        { scope: user.scope, accountId: ACCOUNT, attemptId: ATTEMPT, delivery },
        attemptView() as never,
      ),
    ).toEqual({ refused: 'gone' });
  });
});

describe('a queue that a page made but never put to use', () => {
  it('is empty while the sign-in is still ending, and can never be used', () => {
    // A page the shell hid before it was ever shown has made its queue, but run no effects.
    const user = signIn();
    const entry = makeQueue(user);
    expect(entry.status).toBe('new');
    expect(held(entry)).toMatch(PRIVATE);
    expect(readWhileEnding(user, () => held(entry))).not.toMatch(PRIVATE);
    const handler = vi.fn();
    entry.attach(handler);
    expect(entry.status).toBe('gone');
    expect(handler).not.toHaveBeenCalled();
    expect(lostNoticeFor(user.scope, ACCOUNT).getSnapshot()).toBe(0);
  });
});

describe('a queue that has been let go of', () => {
  it.each([
    ['ended, with an answer not saved', (entry: QueueEntry) => entry.end(), true],
    ['ended, with everything saved', (entry: QueueEntry) => entry.end(), false],
    ['removed to make room', (entry: QueueEntry) => entry.remove(), false],
  ])('is already empty when it was %s', (_name, letGo, edit) => {
    const user = signIn();
    const entry = makeQueue(user);
    entry.attach(() => undefined)();
    if (edit) entry.queue.edit('q1', choices('a'));
    expect(held(entry)).toMatch(PRIVATE);
    letGo(entry);
    expect(held(entry)).not.toMatch(PRIVATE);
    expect(entry.queue.getSnapshot().stopped).toBe(true);
    // Only a refusal or the sign-in ending says that answers were cleared.
    expect(entry.queue.getSnapshot().wiped).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(lostNoticeFor(user.scope, ACCOUNT).getSnapshot()).toBe(edit ? 1 : 0);
  });

  it('is already empty when there was no room for it', () => {
    const user = signIn();
    // Made while there was still room, then put to use after it had gone.
    const late = makeQueue(user);
    for (let n = 0; n < 5; n += 1) {
      const other = makeQueue(user, idOf(n));
      other.attach(() => undefined)();
      other.queue.edit('q1', choices('a'));
    }
    expect(held(late)).toMatch(PRIVATE);
    late.attach(() => undefined);
    expect(late.status).toBe('full');
    expect(held(late)).not.toMatch(PRIVATE);
  });

  it('takes nothing back from a closing reply, a late reply or a fresh copy', async () => {
    const user = signIn();
    let reply: (value: unknown) => void = () => undefined;
    save.mockImplementation(() => new Promise((resolve) => (reply = resolve)));
    const entry = makeQueue(user);
    entry.attach(() => undefined)();
    entry.queue.edit('q1', choices('a'));
    entry.queue.saveSoon();
    entry.end();
    reply({
      outcome: 'saved',
      attempt: progress({ revision: 5, answers: { q1: choices('a') } }),
    });
    await vi.advanceTimersByTimeAsync(0);
    entry.refresh(attemptView({ revision: 9, answers: { q1: choices('b') } }) as never);
    expect(held(entry)).not.toMatch(PRIVATE);

    // A queue that a reply has closed keeps that reply until it is let go of.
    const other = makeQueue(user, idOf(1));
    other.attach(() => undefined)();
    other.queue.edit('q1', choices('a'));
    other.queue.saveSoon();
    reply({
      outcome: 'closed',
      attempt: progress({ revision: 5, state: 'waiting', answers: { q1: choices('b') } }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(other.queue.getSnapshot().closed).not.toBeNull();
    other.end();
    expect(held(other)).not.toMatch(PRIVATE);
  });
});

describe('the hand-in store', () => {
  it('is empty while the sign-in is still ending, and tells the pages that show it', () => {
    const user = signIn();
    beginHandIn(user.scope, ACCOUNT, ATTEMPT);
    beginHandIn(user.scope, ACCOUNT, idOf(1)).accepted();
    const shown = handInFor(user.scope, ACCOUNT, ATTEMPT);
    const heard = vi.fn();
    shown.subscribe(heard);
    expect(shown.getSnapshot()).toBe(true);
    expect(handInUnsure(user.scope, ACCOUNT, idOf(1))).toBe(true);
    const seen = readWhileEnding(user, () => [
      shown.getSnapshot(),
      handInMaybe(user.scope, ACCOUNT, ATTEMPT),
      handInUnsure(user.scope, ACCOUNT, ATTEMPT),
      handInUnsure(user.scope, ACCOUNT, idOf(1)),
    ]);
    expect(seen).toEqual([false, false, false, false]);
    expect(heard).toHaveBeenCalled();
  });

  it('is not filled again by a reply that comes after the sign-in ended', () => {
    const user = signIn();
    const late = [0, 1, 2].map((n) => beginHandIn(user.scope, ACCOUNT, idOf(n)));
    user.end();
    late[0]!.replied({ outcome: 'submitted' });
    late[1]!.accepted();
    late[2]!.answered();
    beginHandIn(user.scope, ACCOUNT, idOf(3)).accepted();
    const shown = handInFor(user.scope, ACCOUNT, idOf(3));
    for (let n = 0; n < 4; n += 1) {
      expect(handInUnsure(user.scope, ACCOUNT, idOf(n))).toBe(false);
    }
    expect(shown.getSnapshot()).toBe(false);
  });
});

describe('the unsaved-answer notice', () => {
  it('is empty while the sign-in is still ending, and tells the pages that show it', () => {
    const user = signIn();
    noteLostAnswers(user.scope, ACCOUNT);
    noteLostAnswers(user.scope, 'account-2');
    const first = lostNoticeFor(user.scope, ACCOUNT);
    const second = lostNoticeFor(user.scope, 'account-2');
    const heard = vi.fn();
    first.subscribe(heard);
    expect([first.getSnapshot(), second.getSnapshot()]).toEqual([1, 1]);
    const seen = readWhileEnding(user, () => [first.getSnapshot(), second.getSnapshot()]);
    expect(seen).toEqual([0, 0]);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('keeps nothing new after the sign-in has ended', () => {
    const user = signIn();
    noteLostAnswers(user.scope, ACCOUNT);
    user.end();
    noteLostAnswers(user.scope, ACCOUNT);
    dismissLostAnswers(user.scope, ACCOUNT, 1);
    expect(claimAnnouncement(user.scope, ACCOUNT, 1)).toBe(false);
    // Again: the first call must not have made a store that remembers it.
    expect(claimAnnouncement(user.scope, ACCOUNT, 2)).toBe(false);
    expect(lostNoticeFor(user.scope, ACCOUNT).getSnapshot()).toBe(0);
  });
});

describe("a page's gate", () => {
  it('stays refused while the sign-in ends, but drops its reason and note', () => {
    const user = signIn();
    const gate = gateFor(user.scope, ACCOUNT, 'mine');
    gate.refuse(refusal(), 'hand_in_refused');
    const before = gate.getSnapshot();
    expect(before).toMatchObject({ reason: 'wrong_site', note: 'hand_in_refused' });
    const seen = readWhileEnding(user, () => gate.getSnapshot());
    // Opening it here could show the page's old data again.
    expect(seen).toEqual({ epoch: -1, refused: true, reason: 'signed_out', note: null });
    expect(seen.epoch).not.toBe(before.epoch);
    expect(gateFor(user.scope, ACCOUNT, 'mine').getSnapshot()).toBe(seen);
  });

  it('cannot be opened or filled after the sign-in has ended', () => {
    const user = signIn();
    const refused = gateFor(user.scope, ACCOUNT, 'refused');
    refused.refuse(refusal(), 'hand_in_unclear');
    const open = gateFor(user.scope, ACCOUNT, 'open');
    user.end();
    const before = [refused.getSnapshot(), open.getSnapshot()];
    refused.reopen();
    // The caller still hears that it was a refusal, so it clears what it holds.
    expect(open.refuse(refusal(), 'hand_in_refused')).toBe(true);
    expect(refused.refuse(refusal(), 'hand_in_refused')).toBe(true);
    expect([refused.getSnapshot(), open.getSnapshot()]).toEqual(before);
    const made = gateFor(user.scope, ACCOUNT, 'made after');
    expect(made.refuse(refusal(), 'hand_in_refused')).toBe(true);
    expect(made.getSnapshot()).toBe(before[0]);
  });

  it.each(['a reply', 'a refusal'] as const)(
    '%s to a request sent before the sign-in ended is not used',
    async (kind) => {
      const user = signIn();
      const gate = gateFor(user.scope, ACCOUNT, 'mine');
      const refuse = vi.fn(() => true);
      const guard: Guard = { gate, refuse };
      let settle: () => void = () => undefined;
      const sent = sendGuarded(
        guard,
        () =>
          new Promise((resolve, reject) => {
            settle = () => (kind === 'a reply' ? resolve('private') : reject(refusal()));
          }),
      );
      user.end();
      settle();
      expect(await sent).toEqual({ status: 'stale' });
      expect(refuse).not.toHaveBeenCalled();
    },
  );
});

describe('a new sign-in on the same account', () => {
  it('starts empty and is not changed by the old one ending', () => {
    const old = signIn();
    const next = signIn();
    noteLostAnswers(old.scope, ACCOUNT);
    beginHandIn(old.scope, ACCOUNT, ATTEMPT);
    gateFor(old.scope, ACCOUNT, 'mine').refuse(refusal(), 'hand_in_refused');
    const entry = makeQueue(old);
    entry.attach(() => undefined)();
    const fresh = makeQueue(next);
    expect(fresh).not.toBe(entry);
    expect(lostNoticeFor(next.scope, ACCOUNT).getSnapshot()).toBe(0);
    expect(handInUnsure(next.scope, ACCOUNT, ATTEMPT)).toBe(false);
    expect(gateFor(next.scope, ACCOUNT, 'mine').getSnapshot().refused).toBe(false);

    noteLostAnswers(next.scope, ACCOUNT);
    beginHandIn(next.scope, ACCOUNT, ATTEMPT);
    fresh.attach(() => undefined)();
    fresh.queue.edit('q1', choices('a'));
    old.end();
    expect(lostNoticeFor(next.scope, ACCOUNT).getSnapshot()).toBe(1);
    expect(handInMaybe(next.scope, ACCOUNT, ATTEMPT)).toBe(true);
    expect(fresh.queue.getSnapshot().answers['q1']).toEqual(choices('a'));
    expect(gateFor(next.scope, ACCOUNT, 'mine').getSnapshot().refused).toBe(false);
    next.end();
  });
});
