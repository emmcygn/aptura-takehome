// @vitest-environment jsdom
/*
 * When access is refused, every queue for that attempt is emptied inside the refusal, even one a
 * page has made but not put to use, and none of them can be used again. A gate keeps only fixed
 * public words about a refusal, and nothing at all about who or what it was for once the sign-in
 * has ended.
 *
 * The page tests use React's real scheduler, without `act`. They refuse an older request after a
 * page is on the screen and before its effects run, which is when a queue could be put to use too
 * late. This is jsdom, so a real browser still has to check what is painted.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { Profiler, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import AttemptPage from './attempt.page';
import { acquireQueue, peekQueue, type QueueEntry } from './attempt-queues';
import { attemptGateKey, gateFor } from './refusal-gate';
import ReviewPage from './review.page';
import StartStep from './start-step.page';
import {
  ATTEMPT,
  attemptView,
  choices,
  currentScope,
  progress,
  resetKit,
  rpc,
  STEP,
} from './test-kit';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

const delivery = rpc.assessments.delivery;
const ACCOUNT = 'account-1';
const PRIVATE = /optionIds|Protocol quiz|Pick one colour|"q1"/;
const REFUSALS = [
  [401, 'UNAUTHORIZED', 'signed_out'],
  [403, 'FORBIDDEN', 'wrong_site'],
  [404, 'NOT_FOUND', 'not_found'],
] as const;

/** A refusal full of details that are easy to find if anything keeps them. */
function refusal(status = 403, code = 'FORBIDDEN', reason = 'wrong_site') {
  const error = new TRPCClientError('marker-message', {
    cause: new HttpFailure(
      new Response(null, {
        status,
        headers: { 'x-request-id': 'marker-request', 'retry-after': '4321' },
      }),
      {
        error: {
          message: 'marker-body',
          code: -32003,
          data: { code, httpStatus: status, reason, fields: { email: ['marker-field'] } },
        },
      },
    ),
  });
  error.stack = 'marker-stack';
  return error;
}

const gate = () => gateFor(currentScope() as never, ACCOUNT, attemptGateKey(ATTEMPT));
const registered = () => peekQueue(currentScope() as never, ACCOUNT, ATTEMPT);
const saved = () => attemptView({ revision: 7, answers: { q1: choices('b') } });

function makeQueue(): QueueEntry {
  const acquired = acquireQueue(
    { scope: currentScope() as never, accountId: ACCOUNT, attemptId: ATTEMPT, delivery },
    saved() as never,
  );
  if ('refused' in acquired) throw new Error(acquired.refused);
  return acquired.entry;
}
function held(entry: QueueEntry) {
  const { answers, conflicts, status, closed } = entry.queue.getSnapshot();
  return JSON.stringify([answers, conflicts, status, closed, entry.view, entry.current()]);
}

beforeEach(() => resetKit());
afterEach(() => cleanup());

describe('every queue for a refused attempt', () => {
  it.each(REFUSALS)(
    'is empty inside a %i, whether or not it is in use, and stays unusable',
    (status, code, reason) => {
      const unused = makeQueue();
      const alsoUnused = makeQueue();
      const used = makeQueue();
      used.attach(() => undefined)();
      used.queue.edit('q1', choices('a'));
      const entries = [unused, alsoUnused, used];
      for (const entry of entries) expect(held(entry)).toMatch(PRIVATE);

      // Read by a listener, so it runs while the refusal is still being handled.
      const inside: string[][] = [];
      gate().subscribe(() => inside.push(entries.map(held)));
      gate().refuse(refusal(status, code, reason));
      expect(inside.length).toBeGreaterThan(0);
      for (const seen of inside.flat()) expect(seen).not.toMatch(PRIVATE);
      expect(registered()).toBeUndefined();

      // Opening the gate again lets a new queue be made. It never brings an old one back.
      gate().reopen();
      for (const entry of entries) {
        const handler = vi.fn();
        const ended = vi.fn();
        entry.attach(handler, ended);
        entry.observe(progress({ revision: 9, state: 'open' }) as never);
        entry.refresh(attemptView({ revision: 9, answers: { q1: choices('a') } }) as never);
        expect(entry.queue.edit('q1', choices('a'))).toBe(false);
        expect(handler).not.toHaveBeenCalled();
        expect(ended).not.toHaveBeenCalled();
        expect(entry.status).not.toBe('ready');
        expect(held(entry)).not.toMatch(PRIVATE);
      }
      expect(registered()).toBeUndefined();
      expect(delivery.saveAnswers.mutate).not.toHaveBeenCalled();
      const fresh = makeQueue();
      fresh.attach(() => undefined);
      expect(registered()).toBe(fresh);
    },
  );

  it('cannot be made while the gate is refused', () => {
    gate().refuse(refusal());
    const acquired = acquireQueue(
      { scope: currentScope() as never, accountId: ACCOUNT, attemptId: ATTEMPT, delivery },
      saved() as never,
    );
    expect(acquired).toEqual({ refused: 'refused' });
  });

  it('is only for that attempt and account', () => {
    const mine = makeQueue();
    const other = '01936f3e-7b1a-7c3d-8e4f-0123456789cc';
    gateFor(currentScope() as never, ACCOUNT, attemptGateKey(other)).refuse(refusal());
    gateFor(currentScope() as never, 'account-2', attemptGateKey(ATTEMPT)).refuse(refusal());
    expect(held(mine)).toMatch(PRIVATE);
    mine.attach(() => undefined);
    expect(mine.status).toBe('ready');
  });
});

describe('what a gate keeps', () => {
  it.each([
    [401, 'UNAUTHORIZED', 'signed_out', 'signed_out'],
    [403, 'FORBIDDEN', 'wrong_site', 'wrong_site'],
    [403, 'FORBIDDEN', 'wrong_role', 'wrong_role'],
    [404, 'NOT_FOUND', 'not_found', 'not_found'],
    // A reason that is not on the list is never kept, whatever it says.
    [403, 'FORBIDDEN', 'marker_reason', 'refused'],
  ])('for a %i (%s, %s) is only a fixed reason and note', (status, code, reason, kept) => {
    const mine = gateFor(currentScope() as never, ACCOUNT, 'mine');
    const { epoch } = mine.getSnapshot();
    expect(mine.refuse(refusal(status, code, reason), 'hand_in_refused')).toBe(true);
    expect(mine.getSnapshot()).toEqual({
      epoch: epoch + 1,
      refused: true,
      reason: kept,
      note: 'hand_in_refused',
    });
  });

  it('after the sign-in ends is one closed state for every gate, old, new or never refused', () => {
    const scope = currentScope();
    const refused = gateFor(scope as never, ACCOUNT, attemptGateKey(ATTEMPT));
    refused.refuse(refusal(), 'hand_in_unclear');
    const open = gateFor(scope as never, ACCOUNT, 'mine');
    const before = open.getSnapshot();
    let inside: unknown[] = [];
    scope.gone.addEventListener('abort', () => {
      const made = gateFor(scope as never, 'account-2', 'made while it ends');
      inside = [refused.getSnapshot(), open.getSnapshot(), made.getSnapshot()];
    });
    scope.ended.abort();
    const later = gateFor(scope as never, ACCOUNT, attemptGateKey(ATTEMPT));
    const states = [...inside, later.getSnapshot()];
    expect(states).toHaveLength(4);
    for (const state of states) {
      expect(state).toMatchObject({ refused: true, reason: 'signed_out', note: null });
      // The very same object: nothing is worked out from, or kept for, one gate.
      expect(state).toBe(states[0]);
    }
    expect(open.getSnapshot().epoch).not.toBe(before.epoch);
    for (const each of [refused, open, later]) {
      each.reopen();
      expect(each.refuse(refusal(), 'hand_in_refused')).toBe(true);
      expect(each.getSnapshot()).toBe(states[0]);
    }
    // No ID is kept: the same key gives the same closed gate as any other key.
    expect(later).toBe(gateFor(scope as never, 'account-9', 'anything'));
  });
});

/*
 * With `act`, effects run before anything else can happen, so it would hide the gap. These tests
 * turn it off and use a root of their own.
 */
describe('a refusal between a page being drawn and its effects, in real React order', () => {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  let root: Root | undefined;
  let box: HTMLDivElement;
  let before: boolean | undefined;

  beforeEach(() => {
    before = environment.IS_REACT_ACT_ENVIRONMENT;
    environment.IS_REACT_ACT_ENVIRONMENT = false;
    box = document.createElement('div');
    document.body.append(box);
    root = createRoot(box);
  });
  afterEach(async () => {
    root?.unmount();
    await tick();
    box.remove();
    environment.IS_REACT_ACT_ENVIRONMENT = before;
  });

  /** A whole task, so everything React has put off has run. */
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
  const show = (page: ReactElement, onCommit: () => void = () => undefined) =>
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <Profiler id="page" onRender={onCommit}>
          {page}
        </Profiler>
      </QueryClientProvider>,
    );
  function later<T>() {
    let resolve: (value: T) => void = () => undefined;
    let reject: (error: unknown) => void = () => undefined;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  /** Runs `then` in the first microtask after the questions are on the screen. */
  function whenDrawn(then: () => void) {
    const seen = new MutationObserver(() => {
      if (!/Pick one colour/.test(box.textContent ?? '')) return;
      seen.disconnect();
      then();
    });
    seen.observe(box, { childList: true, subtree: true, characterData: true });
    return seen;
  }

  it.each(REFUSALS)(
    'an older Submit answered with a %i leaves nothing on the attempt page',
    async (status, code, reason) => {
      // Review is opened directly, so the attempt has no queue. Its Submit is slow.
      delivery.getAttempt.mutate.mockResolvedValue(saved());
      const submit = later<unknown>();
      delivery.submit.mutate.mockReturnValue(submit.promise);
      show(<ReviewPage params={{ attemptId: ATTEMPT }} />);
      await vi.waitFor(() =>
        expect(screen.getByRole('button', { name: 'Submit revision 7' })).toBeVisible(),
      );
      screen.getByRole('button', { name: 'Submit revision 7' }).click();
      await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Hand in' })).toBeVisible());
      screen.getByRole('button', { name: 'Hand in' }).click();
      await tick();
      expect(delivery.submit.mutate).toHaveBeenCalledTimes(1);
      expect(registered()).toBeUndefined();

      // Back to the attempt page, whose own load is allowed.
      const load = later<unknown>();
      delivery.getAttempt.mutate.mockReturnValue(load.promise);
      show(<AttemptPage params={{ attemptId: ATTEMPT }} />);
      await tick();
      // The queue is unused at this point, or this test is not about the gap.
      let usedWhenRefused: boolean | undefined;
      const refusedWhileDrawn: boolean[] = [];
      const stop = gate().subscribe(() => {
        usedWhenRefused = registered() !== undefined;
        refusedWhileDrawn.push(gate().getSnapshot().refused);
      });
      whenDrawn(() => submit.reject(refusal(status, code, reason)));
      load.resolve(saved());
      await vi.waitFor(() => expect(refusedWhileDrawn).toContain(true));
      await tick();
      stop();

      expect(usedWhenRefused).toBe(false);
      expect(box.textContent).not.toMatch(/Pick one colour|Red|Blue|Protocol quiz/);
      expect(screen.queryByRole('radio')).toBeNull();
      expect(registered()).toBeUndefined();
      await tick();
      expect(box.textContent).not.toMatch(/Pick one colour|Protocol quiz/);
      expect(delivery.saveAnswers.mutate).not.toHaveBeenCalled();
    },
  );

  it("Start's read of an attempt does the same", async () => {
    // A queue with unsaved work makes Start send its read. Then the attempt is let go of.
    const old = makeQueue();
    old.attach(() => undefined)();
    old.queue.edit('q1', choices('a'));
    const result = later<unknown>();
    delivery.getResult.mutate.mockReturnValue(result.promise);
    delivery.getStart.mutate.mockResolvedValue({
      state: { status: 'blocked', reason: 'result_pending' },
      serverNow: '2026-12-01T10:00:00.000Z',
      assessment: null,
      latestAttemptId: ATTEMPT,
      applicationId: null,
    });
    show(<StartStep params={{ applicationStepId: STEP }} />);
    await vi.waitFor(() => expect(delivery.getResult.mutate).toHaveBeenCalledTimes(1));
    old.end();
    const load = later<unknown>();
    delivery.getAttempt.mutate.mockReturnValue(load.promise);
    show(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await tick();
    let usedWhenRefused: boolean | undefined;
    const stop = gate().subscribe(() => {
      usedWhenRefused ??= registered() !== undefined;
    });
    whenDrawn(() => result.reject(refusal()));
    load.resolve(saved());
    await vi.waitFor(() => expect(usedWhenRefused).toBeDefined());
    await tick();
    stop();
    expect(usedWhenRefused).toBe(false);
    expect(box.textContent).not.toMatch(/Pick one colour|Protocol quiz/);
    expect(registered()).toBeUndefined();
  });

  it('a page opened again after the refusal shows only what its own new load returns', async () => {
    delivery.getAttempt.mutate.mockResolvedValue(saved());
    show(<AttemptPage params={{ attemptId: ATTEMPT }} />);
    await vi.waitFor(() => expect(box.textContent).toMatch(/Pick one colour/));
    await tick();
    gate().refuse(refusal());
    // Opened again at once, before React has drawn the refusal.
    gate().reopen();
    const load = later<unknown>();
    delivery.getAttempt.mutate.mockReturnValue(load.promise);
    await tick();
    expect(box.textContent).not.toMatch(/Pick one colour|Protocol quiz/);
    expect(screen.queryByRole('radio')).toBeNull();
  });
});
