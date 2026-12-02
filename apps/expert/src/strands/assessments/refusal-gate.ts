import { describeProblem } from '../../problems';
import type { ApiScope } from '../../trpc';

/*
 * A 401, 403 or 404 means a page is not this person's to see. Each page (an attempt, My
 * assessments, one Start page) has a gate, held for the signed-in scope and account. When any
 * request for that page is refused, the gate says so: the page drops everything private at once,
 * and a reply to any request sent before then is ignored. A new request the person makes opens
 * the gate again.
 *
 * A gate keeps only which of these fixed words apply. It never keeps the error, its request ID, its
 * timing, its stack or its fields. The IDs in its key are used only in memory, to close the right
 * gate, while the sign-in lasts. When the sign-in ends the keys go, and every gate it had, or is
 * asked for later, is the same closed state.
 */

const REASONS = ['signed_out', 'wrong_site', 'wrong_role', 'not_found'] as const;
export type RefusalReason = (typeof REASONS)[number] | 'refused';
/** What the refused request was doing, when that is worth saying. */
export type RefusalNote = 'hand_in_unclear' | 'hand_in_refused';

export type GateState = {
  /** Changes every time the gate refuses, opens or closes for good. */
  readonly epoch: number;
  readonly refused: boolean;
  readonly reason: RefusalReason | null;
  readonly note: RefusalNote | null;
};

/** Something private that must be emptied when access is refused. */
export type Private = { clear: () => void };

export type Gate = {
  getSnapshot: () => GateState;
  subscribe: (listener: () => void) => () => void;
  /** Whether something from this epoch may still be used: nothing was refused or opened since. */
  accepts: (epoch: number) => boolean;
  /** Returns true if the error is a refusal. The gate then refuses. */
  refuse: (error: unknown, note?: RefusalNote) => boolean;
  /** The person asked again. Replies to earlier requests are ignored from now on. */
  reopen: () => void;
  /**
   * Empties this inside the next refusal, or the end of the sign-in, before anyone is told. It is
   * held weakly, so something a page made and dropped is not kept for it.
   */
  clearWhenClosed: (held: WeakRef<Private>) => void;
};

/** Which fixed reason this is, or null if it is not a refusal. */
function reasonFor(error: unknown): RefusalReason | null {
  const { status, reason } = describeProblem(error);
  if (status !== 401 && status !== 403 && status !== 404) return null;
  const known = REASONS.find((each) => each === reason);
  if (known) return known;
  return status === 401 ? 'signed_out' : status === 404 ? 'not_found' : 'refused';
}

/** A sign-in that has ended. It is the same for every gate, and says nothing about any of them. */
const CLOSED: GateState = Object.freeze({
  epoch: -1,
  refused: true,
  reason: 'signed_out',
  note: null,
});
const closedGate: Gate = Object.freeze({
  getSnapshot: () => CLOSED,
  subscribe: () => () => undefined,
  accepts: () => false,
  // It is still a refusal, so the caller still clears what it holds. Nothing is kept.
  refuse: (error) => reasonFor(error) !== null,
  reopen: () => undefined,
  clearWhenClosed: (held) => held.deref()?.clear(),
} satisfies Gate);

type Made = { gate: Gate; close: () => void };
const gates = new WeakMap<object, Map<string, Made>>();

/** The one gate for everything about an attempt: its queue, and its page, review and result. */
export const attemptGateKey = (attemptId: string) => `attempt:${attemptId}`;

function makeGate(gone: AbortSignal): Made {
  let state: GateState = { epoch: 0, refused: false, reason: null, note: null };
  let held: Array<WeakRef<Private>> = [];
  const listeners = new Set<() => void>();
  // The signal is read too, so this is closed from the first moment of the end of the sign-in,
  // whichever listener runs first.
  const current = () => (gone.aborted ? CLOSED : state);
  const tell = () => {
    // Emptied before anyone hears, so no listener can read or draw what was private.
    if (current().refused) {
      const all = held;
      held = [];
      for (const each of all) each.deref()?.clear();
    }
    for (const listener of [...listeners]) listener();
  };
  const gate: Gate = {
    getSnapshot: current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    accepts(epoch) {
      const now = current();
      return !now.refused && now.epoch === epoch;
    },
    refuse(error, note) {
      const reason = reasonFor(error);
      if (reason === null) return false;
      if (!gone.aborted) {
        state = { epoch: state.epoch + 1, refused: true, reason, note: note ?? null };
        tell();
      }
      return true;
    },
    reopen() {
      if (gone.aborted) return;
      state = { epoch: state.epoch + 1, refused: false, reason: null, note: null };
      tell();
    },
    clearWhenClosed(next) {
      if (current().refused) {
        next.deref()?.clear();
        return;
      }
      // Anything that has been thrown away since is dropped from the list here.
      held = held.filter((each) => each.deref() !== undefined);
      held.push(next);
    },
  };
  const close = () => {
    state = CLOSED;
    tell();
  };
  return { gate, close };
}

/** One listener for the sign-in. It forgets every key first, then closes every gate it had. */
function gatesFor(scope: ApiScope) {
  const known = gates.get(scope);
  if (known) return known;
  const made = new Map<string, Made>();
  gates.set(scope, made);
  scope.gone.addEventListener(
    'abort',
    () => {
      const all = [...made.values()];
      made.clear();
      gates.delete(scope);
      for (const { close } of all) close();
    },
    { once: true },
  );
  return made;
}

export function gateFor(scope: ApiScope, accountId: string, key: string): Gate {
  if (scope.gone.aborted) return closedGate;
  const made = gatesFor(scope);
  const id = `${accountId}:${key}`;
  const known = made.get(id);
  if (known) return known.gate;
  const fresh = makeGate(scope.gone);
  made.set(id, fresh);
  return fresh.gate;
}
