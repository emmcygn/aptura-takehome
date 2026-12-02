import { Button, ButtonLink, ErrorState } from '@aptura/ui';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { chosenText, isAnswered, isChoiceItem } from './answers';
import { peekQueue } from './attempt-queues';
import {
  noteText,
  resultPath,
  useDelivery,
  useGo,
  sendGuarded,
  type AnswerMap,
  type Content,
  type Delivery,
  type Guard,
  type Progress,
} from './delivery-api';
import { usePageLink, type PageLink } from './page-link';
import { acceptedCountFor, acceptedFor, handInFor } from './hand-in';
import { claimAnnouncement, dismissLostAnswers, lostNoticeFor } from './lost-answers';
import { attemptGateKey, gateFor, type RefusalNote, type RefusalReason } from './refusal-gate';
import { formatClock } from './format';
import type { Countdown } from './use-countdown';

/**
 * Any call for this page that the server answers with 401, 403 or 404 means it is not this
 * person's to see. Pass its error here. For an attempt, the gate empties every queue made for it
 * before this returns, along with their retries and timers.
 */
export function useGuard(key: string): Guard {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  return useMemo(() => {
    const gate = gateFor(scope, accountId, key);
    return { gate, refuse: gate.refuse };
  }, [scope, accountId, key]);
}

/** The gate for everything about one attempt: its page, review and result. */
export const useAttemptGuard = (attemptId: string) => useGuard(attemptGateKey(attemptId));

/**
 * Passes an accepted reply that carries the attempt's progress to the attempt's queue, if it has
 * one. It never makes a queue, and nothing in the reply is treated as saved.
 */
export function useQueueObserver(attemptId: string) {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  return useCallback(
    (progress: Progress) => peekQueue(scope, accountId, attemptId)?.observe(progress),
    [scope, accountId, attemptId],
  );
}

/**
 * Tells an attempt's queue, if it has one, that a page has accepted a reply saying the attempt has
 * ended for good. `open` and `access_ended` are ignored: both can change. It never makes a queue.
 */
export function useEndingObserver() {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  return useCallback(
    (attemptId: string, state: Progress['state']) => {
      if (state === 'open' || state === 'access_ended') return;
      peekQueue(scope, accountId, attemptId.toLowerCase())?.endedForGood();
    },
    [scope, accountId],
  );
}

/**
 * Start knows which attempt is the newest, but not how it ended. If that attempt's queue has
 * answers that may not be saved, this reads its result once for each view of Start and tells the
 * queue about a permanent ending. It uses the attempt's own gate, so a refusal clears its answers.
 * Its reply counts only if neither that gate nor Start's own gate has been refused, or opened again,
 * since it was sent. The read is never sent again for the same view: not after a failure, and not
 * if the page is hidden and shown. Its reply still counts if the person has left Start, because the
 * ending is permanent. It shows nothing.
 */
export function NewestAttemptCheck({
  attemptId,
  view,
  start,
}: {
  attemptId: string;
  view: object;
  /** Start's own guard. */
  start: Guard;
}) {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const { delivery } = useDelivery();
  const guard = useAttemptGuard(attemptId);
  const tellEnding = useEndingObserver();
  // The view it was last sent for. React can run the effect again for the same view (Strict Mode,
  // or a page hidden and shown), so this is set before the read is sent, and nothing cancels it.
  const checked = useRef<object | null>(null);
  useEffect(() => {
    if (checked.current === view) return;
    if (!peekQueue(scope, accountId, attemptId)?.queue.getSnapshot().dirty) return;
    checked.current = view;
    void checkNewest(delivery, { attempt: guard, start }, attemptId, tellEnding);
  }, [scope, accountId, delivery, guard, start, tellEnding, attemptId, view]);
  return null;
}

/** Outside the component, so it does not hold the view while it waits. */
async function checkNewest(
  delivery: Delivery,
  guards: { attempt: Guard; start: Guard },
  attemptId: string,
  tellEnding: (attemptId: string, state: Progress['state']) => void,
) {
  const { gate } = guards.start;
  const { epoch } = gate.getSnapshot();
  if (!gate.accepts(epoch)) return;
  const sent = await sendGuarded(guards.attempt, (options) =>
    delivery.getResult.mutate({ attemptId }, options),
  );
  if (sent.status === 'ok' && gate.accepts(epoch)) {
    tellEnding(attemptId, sent.value.attempt.state);
  }
}

const NOTICE_TEXT =
  'Some answers you typed in this tab may not be saved, because they were not confirmed before access to the page or the attempt ended. If you can still open your assessments, check your answers there.';
/** Dismiss waits this long after a newer notice appears, and after a Dismiss that went through. */
const NEW_NOTICE_HOLD_MS = 400;
const ANNOUNCEMENT = 'A notice about unsaved answers has appeared on this page.';

/**
 * One general notice for every assessment page: answers may not be saved. It says nothing about
 * which attempt or which answers. Only Dismiss clears it, and only what was shown. It is announced
 * to screen readers once, without moving focus: another page showing it does not announce it
 * again, and a problem that happens later does.
 */
export function LostAnswersNotice() {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const store = useMemo(() => lostNoticeFor(scope, accountId), [scope, accountId]);
  const shown = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const root = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLParagraphElement>(null);

  // The announcement. One status element is on the page whether or not there is a notice, and only
  // its text changes. The text shows only while a notice is on screen and has been announced:
  // `spoken` is the notice this page announced. A newer notice does not match it, so the text goes
  // in one commit, and comes back in the next once the new notice is claimed, so it is read out
  // again even though the words are the same. After Dismiss there is no text. A page that is hidden
  // and shown again, Strict Mode and another page showing the same notice do not announce it again.
  const [spoken, setSpoken] = useState(0);
  useEffect(() => {
    if (shown > 0 && claimAnnouncement(scope, accountId, shown)) setSpoken(shown);
  }, [scope, accountId, shown]);

  // Repeated clicks. A notice that appears while the button is on screen cannot be dismissed for a
  // short while, and neither can the next one after a Dismiss went through. This is so a double
  // click, a click already on its way, or the same action repeating cannot clear a notice that the
  // person has not seen. The first notice has no wait. The wait starts in a layout effect, so no
  // click can arrive between the screen being updated and the wait starting.
  const lastShown = useRef(shown);
  const holdUntil = useRef(0);
  useLayoutEffect(() => {
    if (lastShown.current > 0 && shown > lastShown.current) {
      holdUntil.current = performance.now() + NEW_NOTICE_HOLD_MS;
    }
    lastShown.current = shown;
  }, [shown]);

  // Dismiss goes away while it has focus. Focus then goes to the next usable thing on the page, in
  // order, skipping anything disabled, hidden or inert and anything that does not take focus. If
  // there is none, it goes to the status element. It does not move if a newer notice stays, or if
  // focus was never on the button.
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    if (shown > 0) return;
    const focusable =
      'a[href], button, input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])';
    const usable = (element: Element): element is HTMLElement =>
      element instanceof HTMLElement &&
      !element.matches(':disabled') &&
      !element.closest('[hidden], [inert]');
    for (let next = root.current?.nextElementSibling; next; next = next.nextElementSibling) {
      const candidates = [
        ...(next.matches(focusable) ? [next] : []),
        ...next.querySelectorAll(focusable),
      ];
      for (const target of candidates) {
        if (!usable(target)) continue;
        target.focus();
        if (document.activeElement === target) return;
      }
    }
    status.current?.focus();
  }, [shown]);

  return (
    <div ref={root} className="contents">
      <p
        ref={status}
        tabIndex={-1}
        role="status"
        data-testid="lost-announcement"
        className="sr-only"
      >
        {shown > 0 && spoken === shown ? ANNOUNCEMENT : ''}
      </p>
      {shown > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-line p-card">
          <p className="min-w-0 flex-1">{NOTICE_TEXT}</p>
          <Button
            size="sm"
            // In browsers, holding Enter can send a click for each repeat, long after the wait is
            // over. Space usually clicks once, when it is released. A repeated keydown is cancelled
            // for both, so only the first press counts. What a held real key does is a browser
            // check.
            onKeyDown={(event) => {
              if (event.repeat && (event.key === 'Enter' || event.key === ' '))
                event.preventDefault();
            }}
            onClick={(event) => {
              if (performance.now() < holdUntil.current) return;
              refocus.current = event.currentTarget === document.activeElement;
              dismissLostAnswers(scope, accountId, shown);
              // The next notice, if a problem happens right after, is not for this click's repeats.
              holdUntil.current = performance.now() + NEW_NOTICE_HOLD_MS;
            }}
          >
            Dismiss
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Says so when a hand-in sent from this tab has not been answered, so it may still go through,
 * even though the attempt looks open. It never says the answers were not handed in.
 */
export function HandInMaybe({ attemptId }: { attemptId: string }) {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const store = useMemo(
    () => handInFor(scope, accountId, attemptId),
    [scope, accountId, attemptId],
  );
  // Read while rendering, so it is right from the first frame, and follows the count as it changes.
  const maybe = useSyncExternalStore(store.subscribe, store.getSnapshot);
  // Once one was accepted, the attempt is not open, whatever happens to any other.
  const accepted = useAccepted(attemptId);
  if (!maybe || accepted) return null;
  return (
    <p role="note" className="mb-4 rounded-lg border border-line p-card">
      A hand-in you sent from this tab may still go through. It has not been confirmed either way,
      so this attempt may look open for now.
    </p>
  );
}

export const ACCEPTED = 'Your hand-in was accepted. Check the result.';

/**
 * Whether a hand-in for this attempt was accepted in this sign-in. Nothing may show the attempt as
 * open after that, with or without a queue. It is read while rendering, so it is right from the
 * first frame, including when a hidden page is shown again.
 */
export function useAccepted(attemptId: string) {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const id = attemptId.toLowerCase();
  const store = useMemo(() => acceptedFor(scope, accountId, id), [scope, accountId, id]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/**
 * How many of this account's hand-ins have been accepted in this sign-in. Data read before the
 * count went up can be from before a hand-in.
 */
export function useAcceptedCount() {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const store = useMemo(() => acceptedCountFor(scope, accountId), [scope, accountId]);
  const count = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return { store, count };
}

/**
 * Calls `refresh` once each time a hand-in is accepted while the page is showing. A page that is
 * opened, or shown again, loads by itself, so it is not asked twice. `refresh` must never open a
 * refused page.
 */
export function useRefreshWhenAccepted(refresh: () => void) {
  const { store, count } = useAcceptedCount();
  const seen = useRef(0);
  // Before the effect below. It runs when the page is opened and each time it is shown again.
  useEffect(() => {
    seen.current = store.getSnapshot();
  }, [store]);
  useEffect(() => {
    if (count <= seen.current) return;
    seen.current = count;
    refresh();
  }, [count, refresh]);
}

/** In place of an attempt that some other reply may still call open. */
export function AcceptedHandIn({ attemptId }: { attemptId: string }) {
  return (
    <div className="flex flex-col gap-3">
      <p role="status">{ACCEPTED}</p>
      <p>
        <ButtonLink variant="primary" href={resultPath(attemptId)}>
          View result
        </ButtonLink>
      </p>
    </div>
  );
}

/**
 * Remembers whether focus was inside a page's content at the moment that content went away, so a
 * refusal that replaces it can take focus only if the person was using the page. Put `watch` on
 * the content's wrapper, and hand this to what shows the refusal.
 */
export type PageFocus = {
  watch: (node: HTMLElement | null) => (() => void) | undefined;
  claim: (box: HTMLElement | null) => void;
};

export function usePageFocus(): PageFocus {
  const inside = useRef(false);
  // When the whole page goes away (hidden by the shell, or left), what it remembered about focus
  // goes with it. Without this, hiding a page while focus is inside it leaves `inside` set, and a
  // refusal that comes while the page is hidden could take focus when it is shown. This does not
  // run when only the page's content is replaced, so an active page that is refused still counts.
  useEffect(
    () => () => {
      inside.current = false;
    },
    [],
  );
  return useMemo(
    () => ({
      watch(node) {
        if (!node) return undefined;
        inside.current = false;
        // The content is leaving, and the document has not yet moved focus off it.
        return () => {
          inside.current = node.contains(document.activeElement);
        };
      },
      claim(box) {
        // Once: whatever happens next, Strict Mode's second effect and later renders find it used.
        const was = inside.current;
        inside.current = false;
        if (!was || !box) return;
        // Only when focus has been left with nothing, not when the person is using something else.
        const active = document.activeElement;
        if (active !== null && active !== document.body && !box.contains(active)) return;
        const message = box.querySelector<HTMLElement>('[role="alert"] p');
        if (!message) return;
        message.tabIndex = -1;
        message.focus();
      },
    }),
    [],
  );
}

/** An error message that takes focus, once, if focus was on the page it replaced. */
export function FocusedError({
  focus,
  title,
  message,
  onRetry,
}: {
  focus?: PageFocus | undefined;
  title: string;
  message: string;
  /** Left out when trying again cannot work. */
  onRetry?: (() => void) | undefined;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    focus?.claim(box.current);
  }, [focus]);
  return (
    <div ref={box} className="contents">
      <ErrorState title={title} message={message} {...(onRetry ? { onRetry } : {})} />
    </div>
  );
}

/**
 * The person is signed out: the sign-in has ended, or the server said so (401). Once the sign-in
 * has ended, trying again cannot work, so the only way on is to sign in. After a 401 while it has
 * not ended, the session may still be fine, so Try again stays as well.
 */
export function SignedOut({
  note,
  focus,
  onRetry,
}: {
  note?: RefusalNote | undefined;
  focus?: PageFocus | undefined;
  onRetry?: (() => void) | undefined;
}) {
  const ended = usePrivateApi().gone.aborted;
  return (
    <div className="flex flex-col gap-3">
      <FocusedError
        focus={focus}
        title="Your session has ended"
        message={`${note ? `${noteText[note]} ` : ''}Sign in again to carry on.`}
        onRetry={ended ? undefined : onRetry}
      />
      <p>
        <ButtonLink variant="primary" href="/sign-in">
          Sign in
        </ButtonLink>
      </p>
    </div>
  );
}

export function LoadFailure({
  message,
  reason,
  note,
  onRetry,
  focus,
}: {
  message: string;
  /** Why access was refused, if it was. */
  reason?: RefusalReason | undefined;
  /** What was being done when it was refused, if that is worth saying. */
  note?: RefusalNote | undefined;
  onRetry: () => void;
  /** Set when this replaces content the person may have been using. */
  focus?: PageFocus | undefined;
}) {
  if (reason === 'signed_out') return <SignedOut note={note} focus={focus} onRetry={onRetry} />;
  return (
    <div className="flex flex-col gap-3">
      <FocusedError
        focus={focus}
        title={note ? 'This was refused' : 'This could not be loaded'}
        message={note ? `${noteText[note]} ${message}` : message}
        onRetry={onRetry}
      />
      <p>
        <ButtonLink href="/assessments">Back to My assessments</ButtonLink>
      </p>
    </div>
  );
}

export function Unavailable() {
  return (
    <div className="flex flex-col gap-3">
      <p role="alert">This assessment is unavailable. The link is not valid.</p>
      <p>
        <ButtonLink href="/assessments">Back to My assessments</ButtonLink>
      </p>
    </div>
  );
}

/** Each question with the answer that is saved for it. Unanswered ones say so in words. */
export function AnswerList({ content, answers }: { content: Content; answers: AnswerMap }) {
  return (
    <ol className="flex list-decimal flex-col divide-y divide-line pl-6">
      {content.items.map((item) => {
        const chosen = chosenText(item, answers[item.id]);
        return (
          <li key={item.id} className="min-w-0 py-3 wrap-anywhere first:pt-0 last:pb-0">
            <p className="font-medium whitespace-pre-wrap">{item.prompt}</p>
            {!isChoiceItem(item) ? (
              <p>Not available yet</p>
            ) : isAnswered(item, answers[item.id]) ? (
              <ul className="list-disc pl-5">
                {chosen.map((text, position) => (
                  // Two choices may have the same text, so the text alone is not a safe key.
                  <li key={position} className="whitespace-pre-wrap">
                    {text}
                  </li>
                ))}
              </ul>
            ) : (
              <p>Unanswered</p>
            )}
          </li>
        );
      })}
    </ol>
  );
}

const REFRESH_MS = 30_000;

/**
 * For a timed attempt, read it again every 30 seconds and when the page comes back into view.
 * Ops may have added extra time, or ended the attempt.
 */
export function useAttemptRefresh(
  attemptId: string,
  timed: boolean,
  onProgress: (progress: Progress) => void,
) {
  const { delivery } = useDelivery();
  const guard = useAttemptGuard(attemptId);
  const page = usePageLink(guard, onProgress);
  useEffect(() => {
    if (!timed) return;
    const watch: Watch = { delivery, guard, attemptId, page, stopped: false, busy: false };
    const timer = setInterval(() => void refreshAttempt(watch), REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshAttempt(watch);
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      watch.stopped = true;
      clearInterval(timer);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [timed, delivery, attemptId, guard, page]);
}

/** What the two checks below may hold while they wait. The page is reached only by its link. */
type Watch = {
  delivery: Delivery;
  guard: Guard;
  attemptId: string;
  page: PageLink<(progress: Progress) => void>;
  stopped: boolean;
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

async function refreshAttempt(watch: Watch) {
  if (watch.busy) return;
  watch.busy = true;
  const { delivery, guard, attemptId } = watch;
  try {
    // A refusal is handled whether or not the page has gone. Only a success is held back.
    const sent = await sendGuarded(guard, (options) =>
      delivery.getAttempt.mutate({ attemptId }, options),
    );
    if (sent.status === 'ok' && !watch.stopped) watch.page.current?.(sent.value.progress);
  } finally {
    watch.busy = false;
  }
}

/** The time left, and a hidden message that changes only at the moments worth announcing. */
export function TimerBadge({ countdown }: { countdown: Countdown }) {
  // After a permanent ending, time no longer matters. "Time is up" could suggest it ended it.
  if (countdown.remainingSeconds === null || countdown.ended) return null;
  return (
    <>
      <p role="timer" aria-live="off" className="font-medium tabular-nums">
        {countdown.expired ? 'Time is up' : `Time left ${formatClock(countdown.remainingSeconds)}`}
      </p>
      <p role="status" className="sr-only">
        {countdown.announcement}
      </p>
    </>
  );
}

/**
 * After the cutoff, ask the server what counted until the attempt has closed. The first call is
 * what closes an overdue attempt. Every answer goes to `onProgress`, which opens the result when
 * the attempt has ended, and moves the deadline if ops added time. Once that happens `active`
 * goes false and the checks stop.
 */
export function useEndWatch(
  attemptId: string,
  active: boolean,
  onProgress: (progress: Progress) => void,
) {
  const { delivery } = useDelivery();
  const guard = useAttemptGuard(attemptId);
  const page = usePageLink(guard, onProgress);
  useEffect(() => {
    if (!active) return;
    const watch: Watch = { delivery, guard, attemptId, page, stopped: false, busy: false };
    void checkForEnd(watch);
    return () => {
      watch.stopped = true;
      clearTimeout(watch.timer);
    };
  }, [active, attemptId, delivery, guard, page]);
}

async function checkForEnd(watch: Watch) {
  const { delivery, guard, attemptId } = watch;
  // A refusal is handled first, whether or not the page has gone. Only what follows depends on
  // `stopped`: a success is not passed on, and the next check is not made.
  const sent = await sendGuarded(guard, (options) =>
    delivery.getResult.mutate({ attemptId }, options),
  );
  if (sent.status === 'refused' || sent.status === 'stale' || watch.stopped) return;
  if (sent.status === 'ok') {
    watch.page.current?.(sent.value.attempt);
    if (sent.value.attempt.state !== 'open') return;
  }
  watch.timer = setTimeout(() => void checkForEnd(watch), 2_000);
}

/**
 * Opens the result once the attempt has ended. This is an effect on purpose: effects do not run
 * while the shell hides the page, so a late reply can never move the browser from a hidden page.
 */
export function useOpenResultWhenEnded(attemptId: string, beforeLeave: () => void) {
  const go = useGo();
  const [ended, setEnded] = useState(false);
  const before = useRef(beforeLeave);
  useEffect(() => {
    before.current = beforeLeave;
  });
  useEffect(() => {
    if (!ended) return;
    before.current();
    go(resultPath(attemptId), true);
  }, [ended, go, attemptId]);
  return useCallback(() => setEnded(true), []);
}

const noSubscription = () => () => undefined;

/**
 * What this tab still holds for the attempt that is not saved: answers typed on the attempt page,
 * possibly from before the expert moved to another page. Null when nothing is held.
 */
export function useUnsavedAnswers(attemptId: string) {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const entry = peekQueue(scope, accountId, attemptId);
  const snap = useSyncExternalStore(
    entry ? entry.queue.subscribe : noSubscription,
    () => entry?.queue.getSnapshot() ?? null,
  );
  if (!snap || snap.stopped) return null;
  const waiting = snap.dirty || snap.conflicts.length > 0 || snap.failure !== null;
  return waiting
    ? { stuck: snap.failure !== null || snap.gaveUp || snap.conflicts.length > 0 }
    : null;
}

/** A failed refresh. The page below it is the last one that loaded, and is still usable. */
export function RefreshProblem({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="alert">We could not refresh this page. What you see is as you left it. {message}</p>
      <Button size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
