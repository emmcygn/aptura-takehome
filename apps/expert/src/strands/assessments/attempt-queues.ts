import type { ApiScope } from '../../trpc';
import { registerUnsavedWork } from '../../unsaved-work';
import {
  isFinalError,
  isSessionWait,
  newRequestId,
  retryAfterMs,
  type Answer,
  type AttemptView,
  type Delivery,
  type Progress,
} from './delivery-api';
import { noteLostAnswers } from './lost-answers';
import { attemptGateKey, gateFor } from './refusal-gate';
import { SaveQueue } from './save-queue';
import { Deadline } from './use-countdown';

/*
 * Each attempt's save queue lives here, in memory, outside any page. Moving to another page removes
 * the attempt page but not its unsaved answers, which carry on being saved. Nothing is written to
 * browser storage.
 *
 * A queue belongs to one sign-in (the API scope), one account and one attempt. The scope is made
 * again for every new sign-in, so a queue is never shared. When the scope is gone, every queue in
 * it is emptied on the spot.
 *
 * A page going away cannot tell the shell hiding it from the person leaving it, so a page going
 * away never removes a queue. A queue goes when its sign-in ends, when the attempt has ended and the
 * page leaves, when the server says it is not theirs, or when room is needed for another attempt and
 * it is safe to remove.
 *
 * Opening a page only looks things up. Nothing is registered, timed or changed until the page is
 * shown and attaches.
 */

const MAX_QUEUES = 5;
/** The longest a browser timer can run. A longer one runs almost at once. */
const MAX_TIMER_MS = 2_147_483_647;

export type PageHandler = (progress: Progress) => void;

export type QueueEntry = {
  queue: SaveQueue<Answer, Progress>;
  /**
   * A page starts showing the queue. The handler hears every reply. `onEnded` hears about a
   * permanent ending that is known without such a reply (see `endedForGood`), including one from
   * before the page opened. Returns how to stop.
   */
  attach: (handler: PageHandler, onEnded?: () => void) => () => void;
  /** A fresh copy of the attempt from the server. An older copy is ignored. */
  refresh: (view: AttemptView) => void;
  /** Every accepted reply that carries the progress of the attempt, from whichever call. */
  observe: (progress: Progress) => void;
  /**
   * A page learned that the attempt has ended for good, but not from a reply this queue can use as
   * progress. Only the fact is kept: no answers, revision or time. Never call it for
   * `access_ended`, which can change back. It sends nothing. Saves already under way carry on.
   */
  endedForGood: () => void;
  /** The attempt has ended and the page is leaving. Nothing more can be saved. */
  end: () => void;
  /** The last copy of the attempt that loaded. It lets the page show unsaved answers even if a later load fails. */
  readonly view: AttemptView;
  /** The newest progress known, with the deadline worked out as of now rather than as of the reply. */
  current: () => Progress;
  /** `new` until a page attaches. After that `ready`, or why it could not be put to use. */
  readonly status: 'new' | 'ready' | 'full' | 'gone' | 'refused';
  /** False for good once access to the attempt has been refused, or the sign-in has ended. */
  readonly allowed: boolean;
  /** Empties it for good, inside a refusal or the end of the sign-in. */
  clear: () => void;
  /** Nothing is showing it, and nothing in it is waiting to be saved or sent again. */
  readonly safeToRemove: boolean;
  /** Stops it and takes it out. Only for a queue that is safe to remove. */
  remove: () => void;
};

export type Acquired = { entry: QueueEntry } | { refused: 'gone' | 'full' | 'refused' };

type Registry = Map<string, QueueEntry>;
const registries = new WeakMap<object, Registry>();
const keyOf = (accountId: string, attemptId: string) => `${accountId}:${attemptId}`;

/** Leaving the tab with unsaved answers asks first, whichever page is showing. */
const unsaved = new Set<() => boolean>();
function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
}
function syncUnloadWarning() {
  const need = [...unsaved].some((check) => check());
  if (need) window.addEventListener('beforeunload', warnBeforeUnload);
  else window.removeEventListener('beforeunload', warnBeforeUnload);
}

/** The queue in use, if access to its attempt is still allowed. */
export function peekQueue(scope: ApiScope, accountId: string, attemptId: string) {
  const entry = registries.get(scope)?.get(keyOf(accountId, attemptId));
  return entry?.allowed ? entry : undefined;
}

/** Newer by revision, then by the server's clock. */
function newer(next: Progress, known: Progress) {
  return (
    next.revision > known.revision ||
    (next.revision === known.revision && Date.parse(next.serverNow) >= Date.parse(known.serverNow))
  );
}

/**
 * Looks up the queue for an attempt, or makes one that is not yet in use. None is made while access
 * to the attempt is refused. Outside the queue it returns, it only tells the attempt's gate to empty
 * it, so it is safe while a page renders, twice over in Strict Mode. The gate holds the queue
 * weakly: React can make a queue and throw it away, and its answers must not be kept in memory.
 */
export function acquireQueue(
  context: { scope: ApiScope; accountId: string; attemptId: string; delivery: Delivery },
  view: AttemptView,
): Acquired {
  const { scope, accountId, attemptId, delivery } = context;
  if (scope.gone.aborted) return { refused: 'gone' };
  const gate = gateFor(scope, accountId, attemptGateKey(attemptId));
  if (gate.getSnapshot().refused) return { refused: 'refused' };
  const registry = registries.get(scope);
  const existing = peekQueue(scope, accountId, attemptId);
  if (existing) return { entry: existing };
  if (
    registry &&
    registry.size >= MAX_QUEUES &&
    ![...registry.values()].some((e) => e.safeToRemove)
  ) {
    return { refused: 'full' };
  }
  const entry = createEntry(scope, accountId, attemptId, delivery, view);
  gate.clearWhenClosed(new WeakRef(entry));
  return { entry };
}

/** The same attempt with no title, no questions and no answers. Only times and IDs are left. */
function emptied(view: AttemptView): AttemptView {
  return {
    ...view,
    title: '',
    content: { instructions: '', scenario: null, criteria: [], items: [] },
    progress: { ...view.progress, answers: {} },
  };
}

function createEntry(
  scope: ApiScope,
  accountId: string,
  attemptId: string,
  delivery: Delivery,
  firstView: AttemptView,
): QueueEntry {
  const key = keyOf(accountId, attemptId);
  const gate = gateFor(scope, accountId, attemptGateKey(attemptId));
  // It belongs to the gate as it is now. A refusal ends it for good, even if the gate opens again.
  const { epoch } = gate.getSnapshot();
  const allowed = () => gate.accepts(epoch);
  let view = firstView;
  let latest = firstView.progress;
  let page: PageHandler | null = null;
  let tellEnded: (() => void) | undefined;
  let dueTimer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let refusal: 'full' | 'gone' | 'refused' | null = null;
  let released = false;
  let lockedByDeadline = false;
  let stopWatching: Array<() => void> = [];
  const deadline = new Deadline(() => performance.now());
  deadline.observe(firstView.progress);

  const queue = new SaveQueue<Answer, Progress>({
    initial: firstView.progress,
    // Checked again for every send. A refusal has already emptied and stopped the queue by then, so
    // this only guards against a send that was somehow still on its way.
    send: (request, signal) =>
      allowed()
        ? delivery.saveAnswers.mutate({ attemptId, ...request }, { signal })
        : Promise.reject(new Error('Access to this attempt was refused.')),
    newId: newRequestId,
    isFinal: isFinalError,
    // A refused save says the attempt is not theirs. The same gate every page for the attempt reads
    // is told, so whichever page is open drops its data too, as the queue empties.
    wipeOn: (error) => gate.refuse(error),
    waitsForSession: isSessionWait,
    delayFor: retryAfterMs,
    // The live cutoff, from the server's time carried by the monotonic clock: asked by the queue
    // immediately before every send and every limit reset, so a delayed task and a page's old
    // value cannot send late or stop early. Null (no cutoff known) never says "passed".
    cutoffPassed: () => {
      const remaining = deadline.cutoffRemainingMs();
      return remaining !== null && remaining <= 0;
    },
    // An accepted change to an answer is a new reason to tell the person if it is lost: an earlier
    // notice, even a dismissed one, was about answers from before it. Called with nothing about
    // the answer. The queue's own update runs `settle` straight after, with the new answers.
    onEdit: () => {
      said = false;
      // Once a permanent ending is known, it stays known, and the edit is checked against it.
      if (!permanentSeen) endedSeen = false;
    },
    onReply: (reply) => {
      if (!allowed()) return;
      observe(reply.attempt);
      page?.(reply.attempt);
    },
    onWipe: (hadUnsaved) => {
      // Never delete the only copy of an unsaved answer without saying so. Only the fact is kept:
      // not which answers, and nothing worked out from them, so nothing can be matched later.
      if (hadUnsaved) lose();
      // A page that is hidden can still hold this entry. It gets no questions and no answers.
      view = emptied(view);
      latest = view.progress;
      release();
    },
  });

  /** Says once that answers may not be saved. A late reply cannot say it again after Dismiss. */
  let said = false;
  function lose() {
    if (said) return;
    said = true;
    noteLostAnswers(scope, accountId);
  }
  /** The attempt has ended, as far as anything can tell, while answers may still be unsaved. */
  let endedSeen = false;
  /** A permanent ending has been seen, even in a reply that looked older. It never goes back. */
  let permanentSeen = false;
  /** The first permanent ending seen, without answers, for a page that opens or shows later. */
  let permanent: Progress | null = null;
  /**
   * Decides whether the person must be told, from the queue as it is now. It runs when the queue
   * changes and when the end is first seen, so the order of the two does not matter. A closed queue
   * with answers its closing reply does not confirm is told at once. Once the end has been seen,
   * unsaved answers are told only when nothing can still settle them by itself: no save running,
   * no retry waiting, no edit waiting to be sent. A failed or given-up save, and a conflict with
   * nothing else to send, are such cases. While anything can still confirm them, nothing is said.
   */
  function settle() {
    if (said) return;
    const snap = queue.getSnapshot();
    if (snap.wiped) return;
    if (snap.closed) {
      if (snap.dirty) lose();
      return;
    }
    // A save that gave up stays marked as retrying, but nothing will try it again by itself.
    // Work the cutoff stopped is not waiting for anything: nothing will send it any more.
    const waiting = snap.saving || (snap.retrying && !snap.gaveUp && !snap.cutoffStopped);
    if (!endedSeen || !snap.dirty || waiting) return;
    const onlyConflicts = Object.values(snap.status).every(
      (status) => status === 'saved' || status === 'conflict',
    );
    const stuck =
      snap.failure !== null ||
      snap.gaveUp ||
      snap.cutoffStopped ||
      (snap.conflicts.length > 0 && onlyConflicts);
    if (stuck) lose();
  }
  queue.subscribe(settle);

  const check = () => {
    const snap = queue.getSnapshot();
    return snap.dirty && snap.closed === null && !snap.stopped;
  };

  function lockNow() {
    // Once, when the deadline passes. Every reply and every fresh copy looks at the deadline again,
    // and sending everything on each look would cancel the retry wait and start the limit over.
    if (lockedByDeadline) return;
    lockedByDeadline = true;
    queue.lock();
    queue.setUrgent(true);
    // The queue allows one automatic final send after each accepted edit, shared with the page.
    // A deadline that moves, a lock and an unlock that follow it, or a page shown again, do not
    // give another one.
    queue.finalSend();
  }

  /**
   * Looks at the time left and acts on it. Time added since the last look takes the lock off again.
   * A timer never runs longer than a browser allows: when it fires the time left is checked again.
   */
  function checkDeadline() {
    clearTimeout(dueTimer);
    if (!active || released) return;
    const remaining = deadline.remainingMs();
    if (remaining === null) return;
    if (remaining <= 0) {
      lockNow();
      return;
    }
    if (lockedByDeadline) {
      lockedByDeadline = false;
      queue.unlock();
      queue.setUrgent(false);
    }
    dueTimer = setTimeout(checkDeadline, Math.min(remaining, MAX_TIMER_MS));
  }

  function current(): Progress {
    return { ...latest, ...deadline.sample() };
  }

  function observe(progress: Progress) {
    if (released || !allowed()) return;
    deadline.observe(progress);
    const before = latest.state;
    const accepted = newer(progress, latest);
    if (accepted) latest = progress;
    checkDeadline();
    // Approved time that a fresh, accepted reply carries moves the cutoff later: work the cutoff
    // had stopped starts again, under its old limits. Nothing else does.
    if (accepted) queue.resumeAfterExtraTime();
    // Access can come back. Only when the newest known state changes from `access_ended` to `open`
    // is this a new beginning: a new loss then gets its own notice. A late, older reply or any
    // other change of state starts nothing new.
    // A closed queue takes no more edits, so what it lost stays that one loss.
    if (
      accepted &&
      before === 'access_ended' &&
      progress.state === 'open' &&
      queue.getSnapshot().closed === null &&
      // A permanent ending that is known never goes back, so an `open` cannot start a new beginning.
      !permanentSeen
    ) {
      said = false;
      endedSeen = false;
    }
    let tellPage: Progress | null = null;
    if (progress.state !== 'open' && progress.state !== 'access_ended') {
      permanentSeen = true;
      // Kept for a page that comes later (opened again, or shown again after being hidden), with no
      // answers in it. It never goes back, and it is not an estimated server time: it is the reply.
      if (permanent === null) {
        permanent = { ...progress, answers: {} };
        // A page that is showing is told now, once, so it stops taking answers straight away.
        tellPage = progress;
      }
    }
    // A permanent ending (anything but `open` and `access_ended`) always counts, even if its reply
    // looks older: it never goes back. `access_ended` counts only when it is the newest known,
    // because access can come back and an old one may no longer be true.
    if (progress.state !== 'open' && (accepted || progress.state !== 'access_ended')) {
      endedSeen = true;
      settle();
    }
    if (tellPage) page?.(tellPage);
  }

  function release() {
    if (released) return;
    released = true;
    page = null;
    tellEnded = undefined;
    permanent = null;
    clearTimeout(dueTimer);
    unsaved.delete(check);
    for (const stop of stopWatching) stop();
    stopWatching = [];
    const registry = registries.get(scope);
    if (registry?.get(key) === entry) registry.delete(key);
    syncUnloadWarning();
  }

  /** Nothing can use this queue again. A hidden page may still hold it, so it is emptied now. */
  function letGo() {
    release();
    view = emptied(view);
    latest = { ...latest, answers: {} };
    queue.discard();
  }

  /** The first time a page shows this queue, it goes into use. */
  function activate(): 'ready' | 'full' | 'gone' | 'refused' {
    if (refusal) return refusal;
    // Access may have been refused, or the sign-in may have ended, between the page rendering and
    // the page being shown. React runs these effects before it draws the refusal.
    if (!allowed()) {
      refusal = scope.gone.aborted ? 'gone' : 'refused';
      queue.wipe();
      return refusal;
    }
    // A released entry (cleared, ended or removed) is never put to use again, and its page handler
    // is never called, even though it was once active.
    if (released) return 'gone';
    if (active) return 'ready';
    let registry = registries.get(scope);
    if (!registry) {
      registry = new Map();
      registries.set(scope, registry);
    }
    // Other queues may have filled the room since this one was made. Room is made only by removing
    // a queue that is safe to remove. If there is none, this queue is closed before any edit, and
    // nothing unsafe is removed or put over the limit.
    if (registry.size >= MAX_QUEUES) {
      const safe = [...registry.values()].find((e) => e.safeToRemove);
      if (!safe) {
        refusal = 'full';
        letGo();
        return refusal;
      }
      safe.remove();
    }
    registry.set(key, entry);
    active = true;
    unsaved.add(check);
    stopWatching = [registerUnsavedWork(scope.gone, check), queue.subscribe(syncUnloadWarning)];
    checkDeadline();
    return 'ready';
  }

  const entry: QueueEntry = {
    queue,
    get status() {
      return refusal ?? (active ? 'ready' : 'new');
    },
    get allowed() {
      return allowed();
    },
    clear: () => queue.wipe(),
    attach(handler, onEnded) {
      // Without room, or after the sign-in has ended, the page is told nothing: it reads `status`.
      if (activate() !== 'ready') return () => undefined;
      page = handler;
      tellEnded = onEnded;
      // A saved `access_ended` may be old, because access can come back. The page does not end the
      // queue because of it: it waits for a new reply. A new `access_ended` reply, and a permanent
      // ending that is already known, still end it at once.
      const now = current();
      // A permanent ending seen earlier, even in a reply that looked older, is told first.
      if (permanent) handler(permanent);
      else if (permanentSeen) onEnded?.();
      else if (now.state !== 'access_ended') handler(now);
      return () => {
        // Hiding the page and leaving it look the same from here. The queue stays either way.
        if (page !== handler) return;
        page = null;
        tellEnded = undefined;
      };
    },
    get view() {
      return view;
    },
    current,
    get safeToRemove() {
      if (page !== null || released) return false;
      const snap = queue.getSnapshot();
      if (snap.closed) return true;
      return (
        !snap.dirty &&
        snap.conflicts.length === 0 &&
        !snap.saving &&
        !snap.retrying &&
        !snap.waiting &&
        !snap.gaveUp &&
        !snap.flushing &&
        snap.failure === null
      );
    },
    refresh(next) {
      if (released || !allowed()) return;
      if (newer(next.progress, latest)) {
        view = next;
        queue.adoptServer(next.progress);
      }
      observe(next.progress);
    },
    observe,
    endedForGood() {
      if (released || !allowed()) return;
      permanentSeen = true;
      endedSeen = true;
      settle();
      tellEnded?.();
    },
    end() {
      if (released) return;
      // The attempt is over. Answers typed since the last save cannot be saved now: say so.
      if (queue.getSnapshot().dirty) lose();
      letGo();
    },
    remove() {
      if (!entry.safeToRemove) return;
      letGo();
    },
  };
  return entry;
}
