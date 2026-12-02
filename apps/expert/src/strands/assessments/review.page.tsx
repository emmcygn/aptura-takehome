import {
  ActionRow,
  Button,
  ButtonLink,
  Card,
  CardSkeleton,
  Checkbox,
  ConfirmDialog,
  Loading,
} from '@aptura/ui';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { PageProps } from '../../pages';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';
import { beginHandIn, handInUnsure } from './hand-in';
import { isAnswered } from './answers';
import { peekQueue } from './attempt-queues';
import {
  attemptPath,
  errorText,
  isFinalError,
  noteText,
  resultPath,
  useDelivery,
  useGo,
  useLoaded,
  sendGuarded,
  type AttemptView,
  type Delivery,
  type Guard,
  type Progress,
} from './delivery-api';
import { formatTime, isUuid } from './format';
import { makeSafeStore, usePageLink, type PageLink, type SafeStore } from './page-link';
import {
  AcceptedHandIn,
  AnswerList,
  LoadFailure,
  LostAnswersNotice,
  RefreshProblem,
  TimerBadge,
  Unavailable,
  useAccepted,
  useAttemptRefresh,
  useAttemptGuard,
  useEndWatch,
  useOpenResultWhenEnded,
  usePageFocus,
  useQueueObserver,
  useUnsavedAnswers,
} from './parts';
import { sameAnswer } from './save-queue';
import { useCountdown } from './use-countdown';

export default function ReviewPage({ params }: PageProps) {
  const raw = params['attemptId'];
  if (!isUuid(raw)) {
    return (
      <>
        <LostAnswersNotice />
        <Unavailable />
      </>
    );
  }
  const id = raw.toLowerCase();
  return (
    <>
      <LostAnswersNotice />
      <ReviewLoader key={id} attemptId={id} />
    </>
  );
}

function ReviewLoader({ attemptId }: { attemptId: string }) {
  const { delivery } = useDelivery();
  const go = useGo();
  // A fresh read, so this page also works when opened directly or reloaded.
  const guard = useAttemptGuard(attemptId);
  const focus = usePageFocus();
  const { state, epoch, reload, refresh } = useLoaded(
    (signal) => delivery.getAttempt.mutate({ attemptId }, { signal }),
    attemptId,
    guard,
  );
  const ended = state.status === 'ready' && state.data.progress.state !== 'open';
  useEffect(() => {
    if (ended) go(resultPath(attemptId), true);
  }, [ended, go, attemptId]);
  if (state.status === 'error') {
    return (
      <LoadFailure
        message={state.message}
        reason={state.reason}
        note={state.note}
        onRetry={reload}
        focus={focus}
      />
    );
  }
  if (state.status === 'loading' || ended) {
    return (
      <Loading label="Loading your saved answers…">
        <CardSkeleton />
      </Loading>
    );
  }
  return (
    <div ref={focus.watch} className="contents">
      {state.refreshError !== undefined && (
        <RefreshProblem message={state.refreshError} onRetry={reload} />
      )}
      <ReviewBody key={epoch} attemptId={attemptId} view={state.data} refresh={refresh} />
    </div>
  );
}

/**
 * `before` is said only while another try can still work, and may carry advice such as "try
 * again". `after` is said once the server's cutoff has passed instead. The words that are always
 * true are in `text`. Which one shows is decided when the page draws, so it stays true as time
 * passes.
 */
type Notice = { text: string; before?: string; after?: string };

/** What Review shows about its Submit. It is right even if the reply came while it was hidden. */
type SubmitFacts = {
  busy: boolean;
  /** `changes` is the count below when it was set. It is not shown once the count has moved on. */
  notice: (Notice & { changes: number }) | null;
  /**
   * How many times the answers have changed, or a Submit came back `stale`, since the page opened.
   * Each one ends any advice, and any choice the person made, from before it.
   */
  changes: number;
  /** The newest revision a `stale` reply named. Nothing older can be handed in from this page. */
  atLeast: number;
};
type ReviewLink = { observe: (progress: Progress) => void; ended: () => void };

/** What is on the page: the questions, and the answers with the revision they belong to. */
type Shown = { view: AttemptView; progress: Progress };
/** A box the person ticked, and exactly what it was ticked for. */
type Choice = { shown: Shown; changes: number };

/**
 * The newer of what is on the page and what the server just sent. An older reply changes nothing.
 * It returns the same object unless the revision, the answers or the questions are different.
 */
function newest(shown: Shown, view: AttemptView, next: Progress): Shown {
  const now = shown.progress;
  if (next.state !== 'open' || next.revision < now.revision) return shown;
  if (next.revision === now.revision) {
    if (Date.parse(next.serverNow) < Date.parse(now.serverNow)) return shown;
    const same =
      sameAnswer(next.answers, now.answers) && sameAnswer(view.content, shown.view.content);
    if (same) return shown;
  }
  return { view, progress: next };
}
/** Everything Submit may hold while it waits: the attempt and revision, never an answer. */
type SubmitJob = {
  delivery: Delivery;
  guard: Guard;
  scope: ApiScope;
  accountId: string;
  attemptId: string;
  revision: number;
  /** `SubmitFacts.changes` when it was sent. */
  changes: number;
  facts: SafeStore<SubmitFacts>;
  page: PageLink<ReviewLink>;
};

/** Advice was about the revision that was sent. If the answers have changed, only facts are left. */
function say({ facts, changes }: SubmitJob, { text, before, after }: Notice) {
  const now = facts.getSnapshot().changes;
  facts.set({
    notice: {
      text,
      changes: now,
      ...(before !== undefined && now === changes ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
    },
  });
}

/** If the page is hidden or has gone, the queue still hears. The page reads again when shown. */
function tell({ scope, accountId, attemptId, page }: SubmitJob, progress: Progress) {
  if (page.current) page.current.observe(progress);
  else peekQueue(scope, accountId, attemptId)?.observe(progress);
}

/**
 * After a hand-in whose reply may have been lost, and a final answer that is not a refusal, ask
 * what the attempt looks like now. A hand-in that timed out could still finish later, so an open
 * attempt only shows how things are right now.
 */
async function whatHappened(job: SubmitJob, advice: string): Promise<Notice | null> {
  const { delivery, guard, attemptId } = job;
  const sent = await sendGuarded(
    guard,
    (options) => delivery.getResult.mutate({ attemptId }, options),
    { note: 'hand_in_unclear' },
  );
  // Refused, or the page was opened again since: the gate has been told, and there is no notice.
  if (sent.status === 'refused' || sent.status === 'stale') return null;
  if (sent.status === 'ok') {
    // Told even if it is open: it may show that the saved answers have changed.
    tell(job, sent.value.attempt);
    if (sent.value.attempt.state !== 'open') {
      return { text: 'Your attempt has ended. Opening the result…' };
    }
    // "Open" was true when the server answered. After the cutoff it may already be closed, so that
    // part goes then. What stays true is said either way.
    const earlier = ' A hand-in that was sent earlier may still go through.';
    return {
      text: 'We could not confirm whether your answers were handed in.',
      before: ` The attempt is still open right now.${earlier} ${advice}`,
      after: earlier,
    };
  }
  return {
    text: 'We could not tell whether your answers were handed in.',
    before: ` ${advice} Try again in a moment.`,
  };
}

/**
 * Sends one hand-in. What the server really answers ends this request's count, even when the reply
 * comes too late for the page to use (after a refusal, or after the page stopped waiting). Only an
 * accepted (`submitted`) reply is remembered as accepted. A cancelled request, a timeout, a
 * connection failure and a temporary error are not answers, and stay counted. Nothing in a late
 * reply is passed to the page: this only reads its outcome.
 */
async function sendHandIn(
  { delivery, scope, accountId, attemptId, revision }: SubmitJob,
  options: { signal: AbortSignal },
) {
  const flight = beginHandIn(scope, accountId, attemptId);
  try {
    const reply = await delivery.submit.mutate({ attemptId, revision }, options);
    flight.replied(reply);
    // A hand-in the server accepted is a permanent ending. The attempt's queue is told even if
    // this page has gone (Back during a slow hand-in), so an attempt page that is open or
    // opens later stops taking answers at once. The queue ignores it if it was cleared.
    if (reply.attempt.state !== 'open' && reply.attempt.state !== 'access_ended') {
      peekQueue(scope, accountId, attemptId)?.observe(reply.attempt);
    }
    return reply;
  } catch (error) {
    if (isFinalError(error)) flight.answered();
    throw error;
  }
}

/**
 * Sends it and deals with the reply. Returns the words for a final error if another Submit may have
 * worked, so the attempt must be asked about. The reply and the error go when this ends, so neither
 * is held while that question waits.
 */
async function handIn(job: SubmitJob): Promise<string | null> {
  const { guard, scope, accountId, attemptId, facts, page } = job;
  const unsure = () => handInUnsure(scope, accountId, attemptId);
  const sent = await sendGuarded(guard, (options) => sendHandIn(job, options), {
    // Chosen when a refusal arrives. If another Submit may have worked (it is unanswered, or
    // was accepted), a refusal now says nothing about whether the answers were handed in.
    note: () => (unsure() ? 'hand_in_unclear' : 'hand_in_refused'),
  });
  // Refused (the page is replaced, and no follow-up request is made), or an older request.
  if (sent.status === 'refused' || sent.status === 'stale') return null;
  if (sent.status === 'ok') {
    const reply = sent.value;
    tell(job, reply.attempt);
    if (reply.outcome === 'stale') {
      // Always a new check, even if the page already shows this revision or is hidden. The page
      // got the new answers just above. If it is hidden, it loads them when it is shown.
      const { changes, atLeast } = facts.getSnapshot();
      facts.set({
        changes: changes + 1,
        atLeast: Math.max(atLeast, reply.attempt.revision),
        notice: null,
      });
      return null;
    }
    page.current?.ended();
    return null;
  }
  if (!isFinalError(sent.error)) {
    // No answer from the server: it stays counted, and may still go through.
    say(job, {
      text: noteText.hand_in_unclear,
      before: ' Submit the same revision again. It is safe to repeat.',
    });
    return null;
  }
  const advice = errorText(sent.error);
  // A definite answer for this request says nothing about another one that may have worked.
  if (unsure()) return advice;
  say(job, {
    // Only this request is known to have been refused. Whether the attempt was handed in
    // some other way is not, so nothing here says it was not.
    text: noteText.hand_in_refused,
    before: ` ${advice}`,
    after: " We can't confirm yet whether this attempt was handed in.",
  });
  return null;
}

/** Outside the component, so it holds nothing of the page while it waits (see `page-link.ts`). */
async function submitRevision(job: SubmitJob) {
  const { facts } = job;
  // Stops a second Submit at once, before React has drawn anything. The shared Button probably
  // stops a second click first, so no test shows this is needed.
  if (facts.getSnapshot().busy) return;
  facts.set({ busy: true, notice: null });
  try {
    const advice = await handIn(job);
    const notice = advice === null ? null : await whatHappened(job, advice);
    if (notice) say(job, notice);
  } finally {
    facts.set({ busy: false });
  }
}

function ReviewBody({
  attemptId,
  view,
  refresh,
}: {
  attemptId: string;
  view: AttemptView;
  /** An automatic read. It never opens a page that was refused. */
  refresh: () => void;
}) {
  const { delivery } = useDelivery();
  const guard = useAttemptGuard(attemptId);
  const toQueue = useQueueObserver(attemptId);
  // Answers typed earlier that the server may not hold yet. This page shows only what is saved,
  // so handing in now could hand in older answers than the expert expects.
  const unsaved = useUnsavedAnswers(attemptId);
  const hadUnsaved = useRef(false);
  useEffect(() => {
    // Once they have been saved, read the page again so it shows them.
    if (hadUnsaved.current && !unsaved) refresh();
    hadUnsaved.current = unsaved !== null;
  }, [unsaved, refresh]);
  const [facts] = useState(() =>
    makeSafeStore<SubmitFacts>({ busy: false, notice: null, changes: 0, atLeast: 0 }),
  );
  const submitFacts = useSyncExternalStore(facts.subscribe, facts.getSnapshot);
  const { busy, changes, atLeast } = submitFacts;
  const notice = submitFacts.notice?.changes === changes ? submitFacts.notice : null;
  // What is on the page. `live` is the newest copy at once, before React has drawn it, so a click
  // made for what was drawn can be told apart.
  const [shown, setShown] = useState<Shown>(() => ({ view, progress: view.progress }));
  const live = useRef(shown);
  const { progress } = shown;
  const adopt = useCallback(
    (from: AttemptView, next: Progress) => {
      const newer = newest(live.current, from, next);
      if (newer === live.current) return;
      live.current = newer;
      setShown(newer);
      facts.set({ changes: facts.getSnapshot().changes + 1, notice: null });
    },
    [facts],
  );
  // A layout effect, so a fresh copy is taken in before the page is painted or can be clicked.
  useLayoutEffect(() => adopt(view, view.progress), [adopt, view]);
  // Each choice is for exactly what was on the page when it was made.
  const [confirmed, setConfirmed] = useState<Choice | null>(null);
  const [blank, setBlank] = useState<Choice | null>(null);
  const stands = (choice: Choice | null) =>
    choice !== null && choice.shown === shown && choice.changes === changes;
  const blankOk = stands(blank);
  const mustConfirm = changes > 0;
  /** The server has newer answers than the ones here, and they have not loaded yet. */
  const behind = progress.revision < atLeast;
  const countdown = useCountdown(view.progress);
  const alert = useRef<HTMLDivElement>(null);
  const changedAlert = useRef<HTMLDivElement>(null);
  const sendArea = useRef<HTMLDivElement>(null);
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const markEnded = useOpenResultWhenEnded(attemptId, () => undefined);
  // The reply can come after this page stopped waiting for it, or before it was opened.
  const accepted = useAccepted(attemptId);
  useEffect(() => {
    if (accepted) markEnded();
  }, [accepted, markEnded]);
  // Every accepted reply that carries the progress also goes to the attempt's queue, if it has
  // one, so time added here is not missed there. Nothing in it is treated as saved.
  const observe = (next: Progress) => {
    toQueue(next);
    countdown.observe(next);
    adopt(live.current.view, next);
    if (next.state !== 'open') markEnded();
  };
  // Extra time that first arrives with this page's own read (opened or reloaded after ops added
  // time) must reach the queue and this page's timer too. Effects only: nothing here makes a queue.
  const observeRef = useRef(observe);
  useEffect(() => {
    observeRef.current = observe;
  });
  useEffect(() => {
    observeRef.current(view.progress);
  }, [view]);
  useEndWatch(attemptId, countdown.pastCutoff, observe);
  useAttemptRefresh(attemptId, view.progress.dueAt !== null, observe);

  const items = shown.view.content.items;
  const unanswered = items.filter((item) => !isAnswered(item, progress.answers[item.id])).length;
  const allBlank = items.length > 0 && unanswered === items.length;

  useEffect(() => {
    if (notice) alert.current?.focus();
  }, [notice]);
  // Keys still being pressed on Submit, or on a choice that no longer stands, must not act on the
  // new answers. Focus goes to the message, unless the person is using something else.
  const seenChanges = useRef(0);
  useEffect(() => {
    if (seenChanges.current === changes) return;
    seenChanges.current = changes;
    const active = document.activeElement;
    const sending = sendArea.current?.contains(active) && !(active instanceof HTMLAnchorElement);
    if (active === null || active === document.body || sending) changedAlert.current?.focus();
  }, [changes]);

  const page = usePageLink<ReviewLink>(guard, { observe, ended: markEnded });
  /** The access this page was opened with: its sign-in, account and attempt, and no refusal since. */
  const [opened] = useState(() => ({ gate: guard.gate, epoch: guard.gate.getSnapshot().epoch }));
  const canSubmit =
    !countdown.expired &&
    !busy &&
    !unsaved &&
    !behind &&
    (!mustConfirm || stands(confirmed)) &&
    (!allBlank || blankOk);
  // The answers were final when asked: any change since, or the time ending, closes the question.
  const [asking, setAsking] = useState<number | null>(null);
  const submit = () => {
    // Everything is checked again at the click, against what is known now. A click on answers that
    // have since changed, even if React has not drawn the new ones, does nothing.
    const current =
      live.current === shown &&
      facts.getSnapshot().changes === changes &&
      opened.gate === guard.gate &&
      opened.gate.accepts(opened.epoch);
    if (!canSubmit || !current) return;
    void submitRevision({
      delivery,
      guard,
      scope,
      accountId,
      attemptId,
      revision: progress.revision,
      changes,
      facts,
      page,
    });
  };
  if (accepted) return <AcceptedHandIn attemptId={attemptId} />;

  return (
    <div className="flex w-full min-w-0 max-w-3xl flex-col gap-5">
      <Card title={shown.view.title}>
        <div className="flex flex-col gap-2">
          <p>
            These are the answers that will count.{' '}
            {progress.savedAt
              ? `Saved at ${formatTime(progress.savedAt)} (revision ${progress.revision}).`
              : `Nothing has been saved yet (revision ${progress.revision}).`}
          </p>
          <TimerBadge countdown={countdown} />
        </div>
      </Card>
      {unsaved && (
        <div role="alert" className="rounded-lg border border-line p-card">
          <p>
            {countdown.pastCutoff
              ? "Time is up. Your latest answers may not be saved. We can't confirm yet whether this attempt was handed in."
              : unsaved.stuck
                ? 'You have answers that may not be saved yet, so the list below may be older than your latest answers. Go back to your answers to fix that before you hand in.'
                : 'Your latest answers are still being saved. This list shows only what is saved so far, so wait a moment.'}
          </p>
          <p className="mt-2">
            <ButtonLink href={attemptPath(attemptId)}>Back to answers</ButtonLink>
          </p>
        </div>
      )}
      {notice && (
        <div
          ref={alert}
          tabIndex={-1}
          role="alert"
          className="rounded-lg border border-line p-card"
        >
          {notice.text}
          {countdown.pastCutoff ? (notice.after ?? '') : (notice.before ?? '')}
        </div>
      )}
      {mustConfirm && !(notice && stands(confirmed)) && (
        <div
          ref={changedAlert}
          tabIndex={-1}
          role="alert"
          className="rounded-lg border border-line p-card"
        >
          {behind || countdown.pastCutoff
            ? 'Your saved answers changed.'
            : 'Your saved answers changed. Check the answers below again.'}
        </div>
      )}
      <Card title="Your answers">
        <AnswerList content={shown.view.content} answers={progress.answers} />
      </Card>
      {unanswered > 0 && (
        <p role="note">
          {allBlank
            ? countdown.pastCutoff
              ? 'Every question is unanswered.'
              : 'Every question is unanswered. If you hand in now, you hand in a blank attempt and it will be marked that way.'
            : `${unanswered} ${unanswered === 1 ? 'question is' : 'questions are'} unanswered. Unanswered questions get no credit.`}
        </p>
      )}
      <div ref={sendArea} className="contents">
        {mustConfirm && !behind && !countdown.pastCutoff && (
          <Checkbox
            label={`I have checked the answers above. They are revision ${progress.revision}.`}
            checked={stands(confirmed)}
            onCheckedChange={(on) => setConfirmed(on ? { shown, changes } : null)}
          />
        )}
        {allBlank && !countdown.pastCutoff && (
          <Checkbox
            label="I understand I am handing in with no answers."
            checked={blankOk}
            onCheckedChange={(on) => setBlank(on ? { shown, changes } : null)}
          />
        )}
        {countdown.expired && !countdown.ended && (
          <p role="alert">Time is up. Checking what counted…</p>
        )}
        <p>Handing in cannot be undone, and you cannot change answers afterwards.</p>
        <ActionRow>
          {/* Not `disabled`: that would drop keyboard focus while a hand-in is working. A click or
              Enter on it does nothing while it is off: the shared Button ignores it, and `submit`
              checks everything again. */}
          <Button
            variant="primary"
            aria-disabled={canSubmit ? undefined : true}
            onClick={() => {
              if (canSubmit) setAsking(changes);
            }}
          >
            {`Submit revision ${progress.revision}`}
          </Button>
          <ButtonLink href={attemptPath(attemptId)}>Back to answers</ButtonLink>
        </ActionRow>
      </div>
      <ConfirmDialog
        open={asking === changes && !countdown.expired}
        onOpenChange={(open) => setAsking(open ? changes : null)}
        title={`Hand in revision ${progress.revision}?`}
        description={`These answers will count and you cannot change them afterwards.${
          unanswered > 0
            ? ` ${unanswered} ${unanswered === 1 ? 'question is' : 'questions are'} unanswered and will get no credit.`
            : ''
        }`}
        confirmLabel="Hand in"
        cancelLabel="Keep checking"
        onConfirm={() => {
          setAsking(null);
          submit();
        }}
      />
    </div>
  );
}
