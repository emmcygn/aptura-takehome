/*
 * The answer save queue. It has no React in it so it can be tested with plain promises.
 *
 * Rules it keeps:
 * - One save is in flight at a time. Edits made meanwhile wait for the next save.
 * - A save with no reply is sent again, unchanged (same `saveId`, `baseRevision` and
 *   `changes`), before any newer edit goes out.
 * - An answer counts as saved only when no save that touches it is out, and the last confirmed
 *   reply holds that exact value.
 * - After a `stale` reply the expert's edits stay. A later edit is never replaced silently.
 *   Real conflicts wait for a choice.
 * - The queue does not depend on a page. It keeps working when nothing is showing it. A page only
 *   reads its state. `stop` ends it for good.
 */

export type SaveRequest<A> = {
  saveId: string;
  baseRevision: number;
  changes: Readonly<Record<string, A | null>>;
};

export type Progress<A> = {
  revision: number;
  savedAt: string | null;
  answers: Readonly<Record<string, A>>;
};

export type SaveOutcome = 'saved' | 'stale' | 'closed' | 'access_ended';

export type SaveReply<A, P extends Progress<A>> = { outcome: SaveOutcome; attempt: P };

/** `maybe`: part of a save whose result is unknown, so the server may already have it. */
export type ItemStatus = 'saved' | 'saving' | 'unsaved' | 'conflict' | 'maybe';

export type Conflict<A> = { id: string; mine: A | null; saved: A | null };

export type QueueSnapshot<A, P extends Progress<A>> = {
  /** The revision the server last confirmed. */
  revision: number;
  savedAt: string | null;
  /** What the expert sees: saved answers plus edits not yet saved. */
  answers: Readonly<Record<string, A>>;
  status: Readonly<Record<string, ItemStatus>>;
  conflicts: readonly Conflict<A>[];
  /** True while a save has gone out and no reply has come back. */
  saving: boolean;
  /** True after a save got no reply. It will be sent again. */
  retrying: boolean;
  /** Edits are waiting to be sent. */
  waiting: boolean;
  /** Anything that is not yet confirmed as saved. */
  dirty: boolean;
  /** Set when the server said the attempt ended. `attempt` is what counted. */
  closed: { outcome: 'closed' | 'access_ended'; attempt: P } | null;
  /** Set when the server refused a save for good, for example after the session changed. */
  failure: unknown;
  locked: boolean;
  /** The queue was emptied and stopped. Nothing it held is shown or sent any more. */
  stopped: boolean;
  /** Automatic retries ran out. The save is the same one. Only the person can send it again. */
  gaveUp: boolean;
  /** The last edit was refused because the queue holds as many answers as it may. */
  refused: 'limit' | null;
  /** A call is waiting for everything to be saved. */
  flushing: boolean;
  /** What the queue held was thrown away, as opposed to the queue just being finished with. */
  wiped: boolean;
  /** The result of a save that went out is unknown: an earlier send of it got no answer. */
  uncertain: boolean;
  /**
   * The cutoff came and automatic saving stopped, with work not saved or not sent. Extra time that
   * moves the cutoff later can start it again, under its old limits.
   */
  cutoffStopped: boolean;
};

export type FlushResult =
  { ok: true } | { ok: false; reason: 'offline' | 'closed' | 'conflict' | 'failed' | 'cutoff' };

export type SaveQueueOptions<A, P extends Progress<A>> = {
  initial: Progress<A>;
  /** `signal` is aborted when the queue gives up waiting. The same request is then sent again. */
  send: (request: SaveRequest<A>, signal: AbortSignal) => Promise<SaveReply<A, P>>;
  newId: () => string;
  /** Called with every reply, so the page can read the deadline and the state from it. */
  onReply?: (reply: SaveReply<A, P>) => void;
  /** Return true for an error that retrying cannot fix. */
  isFinal?: (error: unknown) => boolean;
  /** Return true when the answers must not be kept at all, for example the attempt is not theirs. */
  wipeOn?: (error: unknown) => boolean;
  /** Return true for a request that was cut short because the session is being checked. */
  waitsForSession?: (error: unknown) => boolean;
  /** Called once after the queue has emptied itself, with whether something unsaved was lost. */
  onWipe?: (hadUnsaved: boolean) => void;
  /**
   * Called when the queue accepts a change that really changes an answer: an edit, or `useSaved`
   * when it changes the current answer. Not for refused or identical edits, `keepMine`, loads, or
   * the server's answers taken in. It gets nothing about the answer. It is called before the
   * queue tells its listeners, so they see the new answers.
   */
  onEdit?: () => void;
  /**
   * True at or after the server's cutoff, read from the live server-adjusted clock. Asked
   * immediately before every send and every reset of a limit. Nothing is sent or reset when it says
   * true, even if the task that asks was set earlier. A save that is already running may finish.
   */
  cutoffPassed?: () => boolean;
  /** The most answers it will hold. A further answer is refused, never an old one dropped. */
  maxAnswers?: number;
  /** Automatic retries of one save before it waits for the person. */
  maxRetries?: number;
  /** How long the server asked us to wait, in milliseconds, if it said. */
  delayFor?: (error: unknown) => number | undefined;
  debounceMs?: number;
  backoffMs?: readonly number[];
  timeoutMs?: number;
  /** Used in the last seconds before the cutoff, when every second counts. */
  urgentTimeoutMs?: number;
  urgentBackoffMs?: number;
};

const MAX_ANSWERS = 50;
const MAX_RETRIES = 12;
/**
 * Replies that settle nothing, one after another with no edit in between (a stale reply again, or
 * a "saved" that still differs from what was sent). The first send again is immediate, as after
 * a real stale reply. The next ones wait, a little longer each time, and then it stops.
 */
const MAX_FOLLOW_UPS = 5;
const ONLINE_GAP_MS = 1_000;
const MAX_SESSION_WAITS = 120;
const SESSION_WAIT_MS = 5_000;
const DEBOUNCE_MS = 800;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;
const TIMEOUT_MS = 15_000;
const URGENT_TIMEOUT_MS = 1_500;
const URGENT_BACKOFF_MS = 500;

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function sameAnswer(left: unknown, right: unknown) {
  return stable(left ?? null) === stable(right ?? null);
}

type Timer = ReturnType<typeof setTimeout>;

export class SaveQueue<A extends object, P extends Progress<A> = Progress<A>> {
  private revision: number;
  private savedAt: string | null;
  private saved: Record<string, A>;
  private draft: Record<string, A>;
  /** Questions edited since the last confirmed reply, even if they were set back again. */
  private touched = new Set<string>();
  private inflight: SaveRequest<A> | null = null;
  private flight: { controller: AbortController; timer: Timer | null } | null = null;
  /** Counts sends. A reply to a send that was given up on is ignored. */
  private sendNo = 0;
  private sending = false;
  private retrying = false;
  private retries = 0;
  private sessionWaits = 0;
  /** Replies in a row that left changes to send, with no new edit and no person's action. */
  private followUps = 0;
  /** An edit was made since the last send went out. */
  private freshEdit = false;
  /**
   * The one automatic final send (see `finalSend`) is still unused. Only an accepted edit that
   * changes an answer sets it again. Nothing else does: not a new deadline, a lock, a page being
   * shown, a reply, a fresh copy, `online` or `retryNow`.
   */
  private finalAllowed = true;
  /** `online` may send once a second at most, for this queue, whatever pages come and go. */
  private onlineHold: Timer | null = null;
  /** One delayed send for the `online` events that came while it was held. */
  private onlineQueued = false;
  /**
   * 0: not an `online` try. 1: the save now running is the one an `online` event allowed after
   * saving had stopped. 2: it is the one immediate follow-up that today's rules allow after that
   * save's reply settled nothing. Either way, if it gets no answer, or its reply settles nothing
   * again, saving stops with every count as it was. An edit, Try again or Review sets it to 0.
   */
  private onlineStage: 0 | 1 | 2 = 0;
  /** The cutoff stopped automatic saving (see `stopForCutoff`). */
  private cutoffStopped = false;
  private conflicts = new Map<string, { mine: A | null; saved: A | null }>();
  private closed: QueueSnapshot<A, P>['closed'] = null;
  private failure: unknown = null;
  private locked = false;
  private stopped = false;
  private wiped = false;
  /** An earlier send of the request in flight had an unknown result. */
  private uncertain = false;
  private gaveUp = false;
  private refused: 'limit' | null = null;
  private urgent = false;
  private debounce: Timer | null = null;
  private retryTimer: Timer | null = null;
  private waiters: Array<(result: FlushResult) => void> = [];
  private listeners = new Set<() => void>();
  private snapshot: QueueSnapshot<A, P>;

  // Not readonly: `wipe` replaces `initial`, which holds the answers the queue started with.
  constructor(private options: SaveQueueOptions<A, P>) {
    this.revision = options.initial.revision;
    this.savedAt = options.initial.savedAt;
    this.saved = { ...options.initial.answers };
    this.draft = { ...options.initial.answers };
    this.snapshot = this.build();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  /** Change one answer. Null clears it. Ignored once the queue is locked or closed. */
  edit(id: string, answer: A | null) {
    if (this.locked || this.closed || this.stopped) return false;
    if (sameAnswer(this.draft[id], answer)) return true;
    if (
      answer !== null &&
      !Object.hasOwn(this.draft, id) &&
      Object.keys(this.draft).length >= (this.options.maxAnswers ?? MAX_ANSWERS)
    ) {
      this.refused = 'limit';
      this.emit();
      return false;
    }
    this.refused = null;
    this.freshEdit = true;
    this.finalAllowed = true;
    this.followUps = 0;
    // The person acted: a save that is running is no longer only the automatic `online` try.
    this.onlineStage = 0;
    if (answer === null) delete this.draft[id];
    else this.draft[id] = answer;
    this.touched.add(id);
    const conflict = this.conflicts.get(id);
    if (conflict) {
      conflict.mine = answer;
      // Back to what the server holds: there is nothing left to settle.
      if (sameAnswer(answer, conflict.saved)) this.conflicts.delete(id);
    }
    this.armDebounce();
    this.options.onEdit?.();
    this.emit();
    return true;
  }

  /** Send now, rather than after the pause. Does not wait for the reply. */
  saveSoon() {
    this.clearDebounce();
    // Once automatic saving has stopped, only an edit, Try again or Review restarts it. Moving
    // between questions is none of these, so it sends nothing then.
    if (this.gaveUp && !this.freshEdit) {
      this.emit();
      return;
    }
    this.pump();
    this.emit();
  }

  /** Send everything now and wait until it is saved, or until it cannot be right now. */
  flush(): Promise<FlushResult> {
    const early = this.settled();
    if (early) return Promise.resolve(early);
    // At or after the cutoff nothing is sent and no limit is reset. It does not hang: it says why.
    if (this.cutoffNow()) {
      this.stopForCutoff();
      return Promise.resolve({ ok: false, reason: 'cutoff' });
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.clearDebounce();
      this.clearRetry();
      this.gaveUp = false;
      this.retries = 0;
      this.sessionWaits = 0;
      this.followUps = 0;
      this.onlineStage = 0;
      this.pump();
      this.emit();
    });
  }

  /**
   * The automatic final send, when time is up: send everything now, once. It can start once before
   * the first edit and once after each accepted edit that changes an answer, and no more, however
   * often it is called. A save that is already running counts as that send. When it has been used
   * it changes no wait, counter or state and sends nothing. The person's own Try again and Review
   * (`retryNow`, `flush`) are not limited by it.
   */
  finalSend() {
    if (!this.finalAllowed) return;
    this.finalAllowed = false;
    if (this.sending) return;
    void this.flush();
  }

  /**
   * The browser came back online. For a save that can still go out without the person doing
   * anything, this may send it again, once a second at most for this queue. Events close together
   * count as one, with one delayed send. It never restarts a save that is running, never clears or
   * retries a final error, never skips an edit's pause, and never resets a retry count, the
   * session waits, the follow-up count or the final-send limit. A normal retry that is waiting is
   * sent now, with its counts as they are. If saving has given up and nothing is running, one
   * event sends one save, and if that gets no answer saving stops again at once: each further
   * try needs a new event. Nothing is sent at or after the cutoff, and that is checked again when
   * a delayed send is due (in `pump`). `retryNow` is the person's own button and is not limited
   * like this.
   */
  reconnected() {
    if (!this.canResendBySelf()) return;
    if (this.onlineHold) {
      this.onlineQueued = true;
      return;
    }
    this.resendOnline();
  }

  /** The page closed or is hidden: the delayed send for `online` events goes. The gap stays. */
  cancelOnline() {
    this.onlineQueued = false;
  }

  /** True at or after the server's cutoff, as the live server-adjusted clock says right now. */
  private cutoffNow() {
    return this.options.cutoffPassed?.() ?? false;
  }

  /**
   * The cutoff has come and something wanted to send or reset a limit. Nothing is sent, nothing is
   * reset, every waiting task is dropped, and every waiting Review call is settled so it cannot
   * hang. A save that is running may finish. An uncertain request stays as it is. The work that is
   * left is marked, so the entry can tell the person if it is lost, with no page open.
   */
  private stopForCutoff() {
    this.cutoffStopped = true;
    this.clearDebounce();
    this.clearRetry();
    this.onlineQueued = false;
    this.onlineStage = 0;
    this.emit();
    this.settleWaiters({ ok: false, reason: 'cutoff' });
  }

  /**
   * The cutoff has moved later (existing approved time, seen in a fresh server reply) and the
   * cutoff had stopped saving: start again, under the old limits and with the same uncertain
   * request. It never restarts a final error, saving that ran out of limits, a closed queue or
   * work that only has conflicts, and it gives no new final send.
   */
  resumeAfterExtraTime() {
    if (!this.cutoffStopped || this.cutoffNow()) return;
    this.cutoffStopped = false;
    if (this.stopped || this.closed || this.failure !== null || this.gaveUp) {
      this.emit();
      return;
    }
    this.pump();
    this.emit();
  }

  private canResendBySelf() {
    if (this.stopped || this.closed || this.wiped || this.failure !== null) return false;
    return this.inflight !== null || Object.keys(this.pending()).length > 0;
  }

  private resendOnline() {
    this.onlineQueued = false;
    // Everything is checked again now, at the time of the send.
    if (!this.canResendBySelf()) return;
    if (this.cutoffNow()) {
      this.stopForCutoff();
      return;
    }
    this.onlineHold = setTimeout(() => {
      this.onlineHold = null;
      if (this.onlineQueued) this.resendOnline();
    }, ONLINE_GAP_MS);
    // A running save, or an edit still in its pause, is left alone, and nothing is reset.
    if (this.sending || this.debounce) return;
    if (this.gaveUp) {
      // Automatic saving had stopped, and nothing is running: this one event may send one save,
      // the same request as before. No count and no limit is reset, and no new set of retries
      // starts. If that save gets no answer, saving stops again at once (see `lost`).
      this.onlineStage = 1;
      this.pump();
      this.emit();
      return;
    }
    if (this.retryTimer) {
      this.clearRetry();
      this.pump();
      this.emit();
    }
  }

  /** Stop taking edits. A save already out, and edits already made, can still finish. */
  lock() {
    this.locked = true;
    this.emit();
  }

  /** Take edits again, for example when extra time arrives just as the old time ran out. */
  unlock() {
    if (!this.locked || this.closed || this.stopped) return;
    this.locked = false;
    this.emit();
  }

  /** The last seconds before the cutoff: give up on slow requests quickly and try again at once. */
  setUrgent(on: boolean) {
    // Already on: nothing starts again, so no wait or timeout that is running is restarted.
    if (on && this.urgent) return;
    this.urgent = on;
    if (!on) return;
    if (this.flight) this.armTimeout(this.options.urgentTimeoutMs ?? URGENT_TIMEOUT_MS);
    if (this.retryTimer) this.armRetry(this.options.urgentBackoffMs ?? URGENT_BACKOFF_MS);
  }

  /** Nothing more will ever be sent, for example because the sign-in it belongs to is gone. */
  stop() {
    this.stopped = true;
    this.clearDebounce();
    this.clearRetry();
    this.onlineQueued = false;
    if (this.onlineHold) clearTimeout(this.onlineHold);
    this.onlineHold = null;
    this.sendNo += 1;
    this.flight?.controller.abort();
    this.endFlight();
    this.settleWaiters({ ok: false, reason: 'failed' });
    this.emit();
  }

  /** Stop, and forget every answer. Late replies find nothing to change. */
  wipe() {
    // Only whether something unsaved is lost is noted, never what it was.
    const hadUnsaved = !this.wiped && !this.closed && this.build().dirty;
    this.wiped = true;
    this.discard();
    this.options.onWipe?.(hadUnsaved);
  }

  /**
   * Stop, and forget every answer, because nothing can use this queue again. Unlike `wipe`, it
   * tells no one that answers were cleared: the caller has already said what was lost.
   */
  discard() {
    this.draft = {};
    this.saved = {};
    this.touched.clear();
    this.conflicts.clear();
    this.inflight = null;
    this.uncertain = false;
    this.closed = null;
    this.failure = null;
    this.retrying = false;
    // The answers the queue started with are private too. Nothing needs them again.
    this.options = {
      ...this.options,
      initial: { revision: this.revision, savedAt: null, answers: {} },
    };
    this.stop();
  }

  /**
   * A fresh copy from the server, for example when the page is opened again. A newer revision goes
   * through the same rules as a stale reply, so unsaved edits are never replaced and the saved
   * revision never goes back. While a save is out, its own reply says what the server holds.
   */
  adoptServer(progress: Progress<A>) {
    if (this.closed || this.inflight || progress.revision <= this.revision) return;
    const before = this.saved;
    this.revision = progress.revision;
    this.savedAt = progress.savedAt;
    this.saved = { ...progress.answers };
    this.reconcile(before, { saveId: '', baseRevision: 0, changes: {} });
    this.touched.clear();
    if (!this.debounce && !this.gaveUp) this.pump();
    this.emit();
    this.settleWaiters();
  }

  /** Try a save that got no reply again now. This is the person's own button, so it is not limited. */
  retryNow() {
    if (this.closed || this.stopped) return;
    // At or after the cutoff nothing is sent and no limit is reset.
    if (this.cutoffNow()) {
      this.stopForCutoff();
      return;
    }
    this.clearRetry();
    this.gaveUp = false;
    this.retries = 0;
    this.sessionWaits = 0;
    this.followUps = 0;
    this.onlineStage = 0;
    if (this.failure !== null) {
      this.failure = null;
      // A request that may already have gone through is never dropped: the same one is sent again,
      // with the same ID, so the server can say whether it was saved. A request whose every result
      // was known to be refused can go, and what is typed now is worked out afresh.
      if (!this.uncertain) this.inflight = null;
    }
    this.pump();
    this.emit();
  }

  /** Take the saved answer for one question and drop the local one. */
  useSaved(id: string) {
    // A queue that has closed or stopped takes no choice: nothing changes and nothing is sent. The
    // same at or after the cutoff, when no choice can lead to a save.
    if (this.closed || this.stopped) return;
    if (this.cutoffNow()) {
      this.stopForCutoff();
      return;
    }
    const conflict = this.conflicts.get(id);
    if (!conflict) return;
    const changes = !sameAnswer(this.draft[id] ?? null, conflict.saved);
    if (conflict.saved === null) delete this.draft[id];
    else this.draft[id] = conflict.saved;
    this.conflicts.delete(id);
    // Only the callback: this does not give another final send. Only an accepted edit does.
    if (changes) this.options.onEdit?.();
    this.afterResolve();
  }

  /** Keep the local answer. It goes out in a new save from the latest revision. */
  keepMine(id: string) {
    if (this.closed || this.stopped) return;
    if (this.cutoffNow()) {
      this.stopForCutoff();
      return;
    }
    if (!this.conflicts.delete(id)) return;
    this.afterResolve();
  }

  private afterResolve() {
    this.pump();
    this.emit();
    this.settleWaiters();
  }

  private armDebounce() {
    this.clearDebounce();
    this.debounce = setTimeout(() => {
      this.debounce = null;
      this.pump();
      this.emit();
    }, this.options.debounceMs ?? DEBOUNCE_MS);
  }

  private clearDebounce() {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null;
  }

  private armRetry(delay: number) {
    this.clearRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.pump();
      this.emit();
    }, delay);
  }

  private clearRetry() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private armTimeout(delay: number) {
    const flight = this.flight;
    if (!flight) return;
    if (flight.timer) clearTimeout(flight.timer);
    flight.timer = setTimeout(() => this.giveUp(flight), delay);
  }

  /** The reply is taking too long. Stop waiting for it. The same save is sent again later. */
  private giveUp(flight: NonNullable<SaveQueue<A, P>['flight']>) {
    if (this.flight !== flight || !this.inflight) return;
    flight.controller.abort();
    this.sendNo += 1;
    this.lost(new Error('The save took too long.'));
  }

  private pending() {
    const changes: Record<string, A | null> = {};
    for (const id of new Set([...Object.keys(this.draft), ...Object.keys(this.saved)])) {
      if (this.conflicts.has(id)) continue;
      const mine = this.draft[id] ?? null;
      if (!sameAnswer(mine, this.saved[id] ?? null)) changes[id] = mine;
    }
    return changes;
  }

  private settled(): FlushResult | null {
    // A queue that has stopped sends nothing, so nothing in it can ever be saved.
    if (this.stopped) return { ok: false, reason: 'failed' };
    if (this.closed) return { ok: false, reason: 'closed' };
    if (this.failure !== null) return { ok: false, reason: 'failed' };
    if (this.inflight || Object.keys(this.pending()).length > 0) return null;
    return this.conflicts.size > 0 ? { ok: false, reason: 'conflict' } : { ok: true };
  }

  private settleWaiters(override?: FlushResult) {
    if (this.waiters.length === 0) return;
    const result = override ?? this.settled();
    if (!result) return;
    const waiting = this.waiters;
    this.waiters = [];
    for (const resolve of waiting) resolve(result);
  }

  private pump() {
    if (this.stopped || this.sending || this.closed || this.failure !== null || this.retryTimer) {
      return;
    }
    if (!this.inflight) {
      const changes = this.pending();
      if (Object.keys(changes).length === 0) {
        this.settleWaiters();
        return;
      }
      // Asked just before the send, whenever the task was set. Never-sent work gets no ID.
      if (this.cutoffNow()) {
        this.stopForCutoff();
        return;
      }
      this.inflight = {
        saveId: this.options.newId(),
        baseRevision: this.revision,
        changes,
      };
    } else if (this.cutoffNow()) {
      this.stopForCutoff();
      return;
    }
    this.cutoffStopped = false;
    const request = this.inflight;
    const controller = new AbortController();
    this.sendNo += 1;
    const no = this.sendNo;
    this.freshEdit = false;
    this.sending = true;
    this.flight = { controller, timer: null };
    this.armTimeout(
      this.urgent
        ? (this.options.urgentTimeoutMs ?? URGENT_TIMEOUT_MS)
        : (this.options.timeoutMs ?? TIMEOUT_MS),
    );
    let sent: Promise<SaveReply<A, P>>;
    try {
      sent = this.options.send(request, controller.signal);
    } catch (error) {
      sent = Promise.reject(error);
    }
    this.whenSettled(sent, no);
  }

  /**
   * In a function of its own, so what waits for the reply holds only the number of the send. It
   * never holds the request, so emptying the queue lets go of the answers in it at once, however
   * long the reply takes.
   */
  private whenSettled(sent: Promise<SaveReply<A, P>>, no: number) {
    void sent.then(
      (value) => {
        if (no === this.sendNo) this.received(value);
      },
      (error: unknown) => {
        if (no === this.sendNo) this.lost(error);
      },
    );
  }

  private endFlight() {
    if (this.flight?.timer) clearTimeout(this.flight.timer);
    this.flight = null;
    this.sending = false;
  }

  private received(reply: SaveReply<A, P>) {
    const request = this.inflight;
    if (!request) return;
    this.endFlight();
    const stage = this.onlineStage;
    this.onlineStage = 0;
    if (stage === 0) {
      // The server replied, so nothing is being retried, even after the cutoff. If these stayed
      // set, work with only a conflict left would look like it was waiting, and its notice would
      // never show.
      this.retrying = false;
      this.gaveUp = false;
      // A save that finishes at or after the cutoff keeps the limits as they were, so approved
      // extra time restarts the work under its old limits, not fresh ones.
      if (!this.cutoffNow()) {
        this.retries = 0;
        this.sessionWaits = 0;
      }
    }
    this.inflight = null;
    const before = this.saved;
    const progress = reply.attempt;
    // An earlier send of this request may have got through without us hearing.
    const unknownBefore = this.uncertain;
    this.uncertain = false;
    this.revision = progress.revision;
    this.savedAt = progress.savedAt;
    this.saved = { ...progress.answers };
    if (reply.outcome === 'saved') {
      this.adopt(before, request);
    } else if (reply.outcome === 'stale') {
      // Two or more saves went in since this one was based. If one of its sends may have got
      // through, it may have gone in before the other change, and sending it again would overwrite
      // that change. Whatever differs is a conflict for the person to settle.
      this.reconcile(
        before,
        request,
        unknownBefore && progress.revision >= request.baseRevision + 2,
      );
    } else {
      this.closed = { outcome: reply.outcome, attempt: progress };
      this.clearDebounce();
      // Before anyone checks what was lost: a question this expert never changed is what the
      // server holds now, as for any other reply. What this expert did change is left as it is.
      this.adopt(before, request);
    }
    this.touched.clear();
    this.options.onReply?.(reply);
    if (this.closed) {
      this.emit();
      this.settleWaiters({ ok: false, reason: 'closed' });
      return;
    }
    // Edits made while this save was out go next, unless their pause is still running. Changes left
    // by a reply that settled nothing do not: they go again once at once, then after a wait that
    // grows, and then not at all until the person acts. This is what stops a server that keeps
    // answering "stale", or "saved" with something else, from being asked in a tight loop.
    const more = Object.keys(this.pending()).length > 0;
    if (!more || this.freshEdit) this.followUps = 0;
    else this.followUps += 1;
    if (stage > 0) {
      if (!more) {
        // The online save settled everything: it clears as any settled save does.
        this.retrying = false;
        this.gaveUp = false;
        this.retries = 0;
        this.sessionWaits = 0;
      } else if (stage === 1 && this.followUps === 1 && !this.debounce) {
        // The one immediate follow-up that today's rules allow. It is part of the same try, and no
        // count is reset by it.
        this.onlineStage = 2;
        this.pump();
        this.emit();
        this.settleWaiters();
        return;
      } else {
        // Settled nothing, and no follow-up is allowed or it was the follow-up: stop, with every
        // count as it was. The next try needs a new `online` event.
        this.gaveUp = true;
        this.retrying = true;
        this.emit();
        this.settleWaiters({ ok: false, reason: 'offline' });
        return;
      }
    }
    if (!this.debounce) {
      if (this.followUps > MAX_FOLLOW_UPS) {
        // Marked as retrying, as when retries run out: nothing will send it again by itself.
        this.gaveUp = true;
        this.retrying = true;
        this.emit();
        this.settleWaiters({ ok: false, reason: 'offline' });
        return;
      }
      if (this.followUps > 1) {
        const steps = this.options.backoffMs ?? BACKOFF_MS;
        const step = steps[Math.min(this.followUps - 2, steps.length - 1)] ?? 1_000;
        this.armRetry(this.urgent ? (this.options.urgentBackoffMs ?? URGENT_BACKOFF_MS) : step);
      } else this.pump();
    }
    this.emit();
    this.settleWaiters();
  }

  /** A save went through. Take in anything the server changed that the expert did not touch. */
  private adopt(before: Record<string, A>, request: SaveRequest<A>) {
    for (const id of new Set([...Object.keys(before), ...Object.keys(this.saved)])) {
      if (Object.hasOwn(request.changes, id) || this.conflicts.has(id) || this.touched.has(id)) {
        continue;
      }
      if (sameAnswer(this.draft[id] ?? null, before[id] ?? null)) this.take(id);
    }
    for (const [id, conflict] of this.conflicts) {
      conflict.saved = this.saved[id] ?? null;
      if (sameAnswer(this.draft[id] ?? null, conflict.saved)) this.conflicts.delete(id);
    }
  }

  /**
   * The save did not go through because another save came first. A question the expert touched
   * since the last confirmed reply, in the save or after it, keeps the expert's answer. It is a
   * conflict only when the other save changed it to something else.
   */
  private reconcile(before: Record<string, A>, request: SaveRequest<A>, forceConflicts = false) {
    const ids = new Set([
      ...Object.keys(this.draft),
      ...Object.keys(before),
      ...Object.keys(this.saved),
    ]);
    for (const id of ids) {
      const mine = this.draft[id] ?? null;
      const older = before[id] ?? null;
      const newer = this.saved[id] ?? null;
      const existing = this.conflicts.get(id);
      if (existing) {
        existing.saved = newer;
        if (sameAnswer(mine, newer)) this.conflicts.delete(id);
        continue;
      }
      if (forceConflicts && Object.hasOwn(request.changes, id)) {
        if (!sameAnswer(mine, newer)) this.conflicts.set(id, { mine, saved: newer });
        continue;
      }
      const touched =
        Object.hasOwn(request.changes, id) || this.touched.has(id) || !sameAnswer(mine, older);
      if (!touched) this.take(id);
      else if (!sameAnswer(mine, newer) && !sameAnswer(older, newer)) {
        this.conflicts.set(id, { mine, saved: newer });
      }
    }
  }

  private take(id: string) {
    const value = this.saved[id];
    if (value === undefined) delete this.draft[id];
    else this.draft[id] = value;
  }

  private lost(error: unknown) {
    if (!this.inflight) return;
    this.endFlight();
    const onlineTry = this.onlineStage > 0;
    this.onlineStage = 0;
    if (this.options.wipeOn?.(error)) {
      this.wipe();
      return;
    }
    if (this.options.isFinal?.(error)) {
      // The server answered, so nothing is automatically tried again. If an earlier send of this
      // request may have got through, it still counts as unknown: see `retryNow`.
      this.failure = error;
      this.retrying = false;
      this.emit();
      this.settleWaiters({ ok: false, reason: 'failed' });
      return;
    }
    // No answer, a time-out or a cancellation: this send may have got through without us hearing.
    this.uncertain = true;
    this.retrying = true;
    if (onlineTry) {
      // The one try an `online` event allowed after saving had stopped. Whatever went wrong, saving
      // stops again at once, with every count as it was. The next try needs a new event.
      this.gaveUp = true;
      this.emit();
      this.settleWaiters({ ok: false, reason: 'offline' });
      return;
    }
    // At or after the cutoff no retry is set: the request stays as it is, with its ID and contents.
    if (this.cutoffNow()) {
      this.stopForCutoff();
      return;
    }
    // A request cut short while the session is being checked says nothing about the save. It
    // waits for the session, a little longer each time, and does not use up the retry limit.
    const waitingForSession = this.options.waitsForSession?.(error) ?? false;
    if (waitingForSession) this.sessionWaits += 1;
    else this.retries += 1;
    if (
      this.retries > (this.options.maxRetries ?? MAX_RETRIES) ||
      this.sessionWaits > MAX_SESSION_WAITS
    ) {
      // The same save stays as it is. Only the person can send it again.
      this.gaveUp = true;
      this.emit();
      this.settleWaiters({ ok: false, reason: 'offline' });
      return;
    }
    const steps = this.options.backoffMs ?? BACKOFF_MS;
    const step = waitingForSession
      ? SESSION_WAIT_MS
      : (steps[Math.min(this.retries - 1, steps.length - 1)] ?? 1_000);
    const asked = this.options.delayFor?.(error) ?? 0;
    // A retry is coming by itself, so saving has not stopped. After an edit, this can still be set
    // from before it. If it stayed set, `online` would mark its one try without sending anything,
    // and the retry would then stop early. It would also show the wrong message, and the notice
    // could come too soon.
    this.gaveUp = false;
    this.armRetry(
      this.urgent ? (this.options.urgentBackoffMs ?? URGENT_BACKOFF_MS) : Math.max(step, asked),
    );
    this.emit();
    this.settleWaiters({ ok: false, reason: 'offline' });
  }

  private emit() {
    this.snapshot = this.build();
    for (const listener of [...this.listeners]) listener();
  }

  private build(): QueueSnapshot<A, P> {
    const status: Record<string, ItemStatus> = {};
    // While a save is out the server may hold what it sent, so the work is not done, even if the
    // answer has since been cleared and the draft and the saved answers look the same.
    let dirty = this.inflight !== null;
    const ids = new Set([
      ...Object.keys(this.draft),
      ...Object.keys(this.saved),
      ...Object.keys(this.inflight?.changes ?? {}),
    ]);
    for (const id of ids) {
      const mine = this.draft[id] ?? null;
      let item: ItemStatus;
      if (this.conflicts.has(id)) item = 'conflict';
      else if (this.inflight && Object.hasOwn(this.inflight.changes, id)) {
        // The server may already hold what was sent, so the saved value says nothing yet. If an
        // earlier send of it got no answer, whatever it held may be saved already: it is neither
        // "saving" nor "not saved", it may not be saved yet.
        item = this.uncertain
          ? 'maybe'
          : sameAnswer(mine, this.inflight.changes[id] ?? null)
            ? 'saving'
            : 'unsaved';
      } else item = sameAnswer(mine, this.saved[id] ?? null) ? 'saved' : 'unsaved';
      status[id] = item;
      if (item !== 'saved') dirty = true;
    }
    return {
      revision: this.revision,
      savedAt: this.savedAt,
      answers: { ...this.draft },
      status,
      conflicts: [...this.conflicts].map(([id, value]) => ({ id, ...value })),
      saving: this.sending,
      retrying: this.retrying,
      waiting: this.debounce !== null || (!this.sending && dirty && !this.retrying),
      dirty,
      closed: this.closed,
      failure: this.failure,
      locked: this.locked,
      stopped: this.stopped,
      gaveUp: this.gaveUp,
      refused: this.refused,
      flushing: this.waiters.length > 0,
      wiped: this.wiped,
      uncertain: this.uncertain,
      cutoffStopped: this.cutoffStopped,
    };
  }
}
