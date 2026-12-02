import { ActionRow, Button, ButtonLink, Card, CardSkeleton, Loading, TextLink } from '@aptura/ui';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { PageProps } from '../../pages';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { chosenText, isChoiceItem } from './answers';
import { acquireQueue, peekQueue, type QueueEntry } from './attempt-queues';
import {
  errorText,
  resultPath,
  reviewPath,
  useDelivery,
  useGo,
  useLoaded,
  type Answer,
  type AttemptView,
  type Progress,
} from './delivery-api';
import { formatTime, isUuid } from './format';
import { usePageLink, type PageLink } from './page-link';
import {
  AcceptedHandIn,
  HandInMaybe,
  LoadFailure,
  LostAnswersNotice,
  RefreshProblem,
  TimerBadge,
  Unavailable,
  useAccepted,
  useAttemptGuard,
  useAttemptRefresh,
  useEndWatch,
  useOpenResultWhenEnded,
  usePageFocus,
} from './parts';
import { QuestionFields } from './question-fields';
import type { FlushResult, QueueSnapshot } from './save-queue';
import { useCountdown } from './use-countdown';

export default function AttemptPage({ params }: PageProps) {
  const raw = params['attemptId'];
  if (!isUuid(raw)) {
    return (
      <>
        <LostAnswersNotice />
        <Unavailable />
      </>
    );
  }
  // The same attempt written in capital or small letters is one attempt, one queue, one gate.
  const id = raw.toLowerCase();
  return (
    <>
      <LostAnswersNotice />
      <AttemptLoader key={id} attemptId={id} />
    </>
  );
}

function AttemptLoader({ attemptId }: { attemptId: string }) {
  const { delivery } = useDelivery();
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const guard = useAttemptGuard(attemptId);
  const focus = usePageFocus();
  const { state, refused, epoch, reload } = useLoaded(
    (signal) => delivery.getAttempt.mutate({ attemptId }, { signal }),
    attemptId,
    guard,
  );
  // Answers typed on an earlier visit are still held in memory, with the questions they belong to.
  // They stay on the page even while this visit is still loading, or if it fails to load. A refusal
  // always comes first: after one, nothing held is ever shown.
  const held = refused ? undefined : peekQueue(scope, accountId, attemptId);
  if (state.status !== 'ready' && held) {
    return (
      <div ref={focus.watch} className="contents">
        <HandInMaybe attemptId={attemptId} />
        {state.status === 'error' && <RefreshProblem message={state.message} onRetry={reload} />}
        <Runner key={epoch} attemptId={attemptId} view={held.view} />
      </div>
    );
  }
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
  if (state.status === 'loading') {
    return (
      <Loading label="Loading your attempt…">
        <CardSkeleton />
      </Loading>
    );
  }
  // Once the attempt has loaded, the runner stays, whatever a later reload does. It holds the
  // answers the expert has typed.
  return (
    <div ref={focus.watch} className="contents">
      <HandInMaybe attemptId={attemptId} />
      {state.refreshError !== undefined && (
        <RefreshProblem message={state.refreshError} onRetry={reload} />
      )}
      <Runner key={epoch} attemptId={attemptId} view={state.data} />
    </div>
  );
}

type Snapshot = QueueSnapshot<Answer, Progress>;

/** The one thing wrong with saving right now, if anything. Only changes here are announced. */
function problemOf(snap: Snapshot, online: boolean) {
  if (snap.failure !== null) return 'stopped';
  if (snap.gaveUp) return 'gaveUp';
  if (snap.retrying) return online ? 'retrying' : 'offline';
  if (snap.conflicts.length > 0) return 'conflict';
  return null;
}

const problemText = {
  gaveUp:
    'We stopped trying automatically. Your latest answers may not be saved yet. Use Try saving again.',
  stopped: 'Saving has stopped. Your answers are still on the page. Use Try saving again.',
  retrying: 'Your latest answers may not be saved yet. The server has not replied. Trying again.',
  offline:
    'You are offline. Your latest answers may not be saved yet. We will try again when you are back.',
  conflict: 'Some answers differ from a saved version. Choose Use saved or Keep mine.',
} as const;

/**
 * After the server's cutoff nothing can be saved, whatever is tried. These say what is known: the
 * answers may not be saved (only when some are not, or may not be), and whether the attempt was
 * handed in is not confirmed. Nothing here suggests another try.
 */
const timeUpText = (unsure: boolean) =>
  unsure
    ? "Time is up. Your latest answers may not be saved. We can't confirm yet whether this attempt was handed in."
    : "Time is up. We can't confirm yet whether this attempt was handed in.";

type NoticeType = 'conflict' | 'failed' | 'gaveUp' | 'offline' | 'cutoff';

/**
 * Whether what Review found is still true. Its message goes as soon as it is not: the save went
 * through, the error was cleared, or the conflict was settled. The cutoff never stops being true.
 */
function stillTrue(type: NoticeType, snap: Snapshot) {
  switch (type) {
    case 'cutoff':
      return true;
    case 'conflict':
      return snap.conflicts.length > 0;
    case 'failed':
      return snap.failure !== null;
    case 'gaveUp':
    case 'offline':
      return snap.dirty || snap.retrying || snap.uncertain;
  }
}

/** The words for what Review found, chosen when the page draws. */
function noticeText(type: NoticeType, snap: Snapshot, afterCutoff: boolean) {
  // After the cutoff nothing can be saved, so no message offers another try or a choice.
  if (afterCutoff || type === 'cutoff') return timeUpText(snap.dirty || snap.uncertain);
  switch (type) {
    case 'conflict':
      return 'Some answers differ from a saved version. Choose Use saved or Keep mine for each one first.';
    case 'failed':
      return `We could not confirm that your latest answers were saved. ${errorText(snap.failure)}`;
    case 'gaveUp':
      return problemText.gaveUp;
    case 'offline':
      return 'Your latest answers may not be saved yet, so you cannot review them. Check your connection. We keep trying.';
  }
}

function saveStatus(snap: Snapshot, online: boolean, afterCutoff: boolean) {
  if (snap.closed) return 'This attempt has ended.';
  if (afterCutoff && (snap.dirty || snap.uncertain)) {
    return 'Time is up. Your latest answers may not be saved.';
  }
  const problem = afterCutoff ? null : problemOf(snap, online);
  if (problem === 'stopped') {
    return `Saving has stopped. ${errorText(snap.failure)}${
      snap.uncertain ? ' Your latest answers may not be saved yet.' : ''
    }`;
  }
  if (problem) return problemText[problem];
  if (snap.uncertain) return 'May not be saved yet';
  if (snap.saving) return 'Saving…';
  if (snap.dirty) return 'Not saved yet';
  return snap.savedAt
    ? `All answers saved at ${formatTime(snap.savedAt)} (revision ${snap.revision})`
    : 'Nothing to save yet';
}

const itemLabel = {
  saved: 'Saved',
  saving: 'Saving…',
  unsaved: 'Not saved yet',
  maybe: 'May not be saved yet',
  conflict: 'Differs',
};

/** Why this page cannot take answers: no room for another queue, or the sign-in has ended. */
function Blocked({ reason }: { reason: 'full' | 'gone' }) {
  return (
    <div className="flex flex-col gap-3">
      <p role="alert">
        {reason === 'full'
          ? 'You have other attempts with answers that may not be saved yet. Open one of them and let it finish saving first.'
          : 'You were signed out. Sign in again to carry on.'}
      </p>
      <p>
        <ButtonLink href="/assessments">Back to My assessments</ButtonLink>
      </p>
    </div>
  );
}

/**
 * The queue is kept outside this page, so going to another page and back does not lose answers
 * that are still being saved. This page only shows it.
 */
function Runner({ attemptId, view }: { attemptId: string; view: AttemptView }) {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const { delivery } = useDelivery();
  const accepted = useAccepted(attemptId);
  // No queue is made for an attempt whose hand-in was accepted, whatever this copy of it says. One
  // that is already there stays, because its unsaved answers may need a notice (see `RunnerBody`).
  const [acquired] = useState(() =>
    accepted && !peekQueue(scope, accountId, attemptId)
      ? ({ refused: 'accepted' } as const)
      : acquireQueue({ scope, accountId, attemptId, delivery }, view),
  );
  if ('refused' in acquired) {
    if (acquired.refused === 'accepted') return <AcceptedEnding attemptId={attemptId} />;
    // Refused access is shown by the page above, which checks it first.
    return acquired.refused === 'refused' ? null : <Blocked reason={acquired.refused} />;
  }
  return <RunnerBody attemptId={attemptId} view={view} entry={acquired.entry} />;
}

/** Says so, and opens the result. */
function AcceptedEnding({ attemptId }: { attemptId: string }) {
  const markEnded = useOpenResultWhenEnded(attemptId, () => undefined);
  useEffect(markEnded, [markEnded]);
  return <AcceptedHandIn attemptId={attemptId} />;
}

type RunnerLink = { saved: (result: FlushResult) => void };

/** Outside the component, so it holds no questions or answers while it waits for the save. */
async function reviewWhenSaved(queue: QueueEntry['queue'], page: PageLink<RunnerLink>) {
  const result = await queue.flush();
  page.current?.saved(result);
}

function RunnerBody({
  attemptId,
  view,
  entry,
}: {
  attemptId: string;
  view: AttemptView;
  entry: QueueEntry;
}) {
  const { queue } = entry;
  const observeRef = useRef<(sample: Progress) => void>(() => undefined);
  const snap = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  // Seeded from what the queue knows, which may be newer than this copy of the attempt.
  const countdown = useCountdown(entry.current());
  const [index, setIndex] = useState(0);
  // What Review found, as a type. Its words are chosen when the page draws, so they are true at
  // that moment: after the cutoff nothing here can suggest another try.
  const [notice, setNotice] = useState<NoticeType | null>(null);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [announcement, setAnnouncement] = useState('');
  const [toReview, setToReview] = useState(false);
  const go = useGo();
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  const retryFocused = useRef(false);
  const resolving = useRef(false);
  // The server's cutoff has passed: nothing can be saved now.
  const afterCutoff = countdown.pastCutoff;

  // Once the attempt has ended and the page leaves, nothing more can be saved: the queue goes.
  const markEnded = useOpenResultWhenEnded(attemptId, () => entry.end());

  // This page hears every reply while it is showing. The shell can hide it, React Strict Mode
  // can mount it twice, and the router can remove it. None of that touches the queue.
  useEffect(() => {
    observeRef.current = (next) => {
      // One path for every reply that carries the deadline: the queue and the page both hear it.
      entry.observe(next);
      countdown.observe(next);
      if (next.state !== 'open') markEnded();
    };
  });
  const [blocked, setBlocked] = useState<'full' | 'gone' | null>(null);
  useEffect(() => {
    const detach = entry.attach((next) => observeRef.current(next), markEnded);
    // If there was no room, or the sign-in had ended, the queue is closed and this says why.
    if (entry.status === 'full' || entry.status === 'gone') setBlocked(entry.status);
    return detach;
  }, [entry, markEnded]);
  // The hand-in's reply tells a queue that is in use. This also covers one that was not in use yet.
  const accepted = useAccepted(attemptId);
  useEffect(() => {
    if (!accepted) return;
    entry.endedForGood();
    markEnded();
  }, [accepted, entry, markEnded]);
  useEffect(() => {
    const up = () => {
      setOnline(true);
      // At most one send a second for the queue, only for work that can go out by itself. The
      // queue itself checks the live cutoff, immediately before any send, so this page's React
      // value is never what decides.
      queue.reconnected();
    };
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
      // A page that closes or is hidden takes its delayed send with it. The gap stays.
      queue.cancelOnline();
    };
  }, [queue]);

  // The page is shown again after a reload. The queue takes the fresh copy through its conflict
  // rules, so unsaved edits stay and the revision never goes back. The deadline and state may
  // have moved. Every reply carries both, and the state decides: a repeated save can be answered
  // "saved" for an attempt that has since ended.
  useEffect(() => {
    entry.refresh(view);
    observeRef.current(view.progress);
  }, [entry, view]);
  // Time is up: no more edits. What was already typed still gets its save, with short waits.
  useEffect(() => {
    if (!countdown.expired) {
      queue.unlock();
      queue.setUrgent(false);
      return;
    }
    queue.lock();
    queue.setUrgent(true);
    // The same limited final send the queue entry uses: showing this page again does not add one.
    queue.finalSend();
  }, [countdown.expired, queue]);
  useEndWatch(attemptId, countdown.pastCutoff, (next) => observeRef.current(next));
  useEffect(() => {
    if (snap.closed) markEnded();
  }, [snap.closed, markEnded]);
  useEffect(() => {
    if (toReview) go(reviewPath(attemptId));
  }, [toReview, go, attemptId]);

  useAttemptRefresh(attemptId, view.progress.dueAt !== null, (next) => observeRef.current(next));

  useEffect(() => {
    if (!moved.current) {
      moved.current = true;
      return;
    }
    heading.current?.focus();
  }, [index]);

  // The button that was just used is gone with its conflict. Focus goes to the next conflict's
  // first button, or to the question when none are left.
  const conflictCount = snap.conflicts.length;
  useEffect(() => {
    if (!resolving.current) return;
    resolving.current = false;
    const next = document.querySelector<HTMLElement>('[data-conflict-first]');
    (next ?? heading.current)?.focus();
  }, [conflictCount]);

  // Say out loud only when saving goes wrong, and when it recovers. Never every save.
  // After the cutoff nothing suggests another try, and nothing here is announced again.
  const problem = afterCutoff ? null : problemOf(snap, online);
  const lastProblem = useRef<ReturnType<typeof problemOf>>(null);
  useEffect(() => {
    if (afterCutoff) {
      lastProblem.current = null;
      retryFocused.current = false;
      setAnnouncement('');
      return;
    }
    if (problem) setAnnouncement(problemText[problem]);
    else if (lastProblem.current) setAnnouncement('Saving is working again.');
    lastProblem.current = problem;
    // The button that was being used is gone. Put focus somewhere that still exists.
    if (!problem && retryFocused.current) {
      retryFocused.current = false;
      heading.current?.focus();
    }
  }, [problem, afterCutoff]);

  // After the cutoff nothing is being saved any more, so no label says "yet" or "Saving…". A save
  // that is out or whose result is unknown is "May not be saved", never "Not saved".
  const labelFor = (status: keyof typeof itemLabel) => {
    // After a final error, a save that went out may have worked: never "Saving…" and never a flat
    // "Not saved". The same words as any save whose result is unknown.
    if (snap.failure !== null && status !== 'saved' && status !== 'conflict') {
      return afterCutoff ? 'May not be saved' : itemLabel.maybe;
    }
    if (!afterCutoff) return itemLabel[status];
    if (status === 'saved') return 'Saved';
    if (status === 'conflict') return 'Differs';
    if (status === 'unsaved' && !(snap.saving || snap.uncertain || snap.retrying)) {
      return 'Not saved';
    }
    return 'May not be saved';
  };

  const items = view.content.items;
  const item = items[index];
  const frozen = countdown.expired || snap.locked || snap.closed !== null || snap.failure !== null;

  const move = (to: number) => {
    queue.saveSoon();
    setNotice(null);
    setIndex(to);
  };
  const page = usePageLink<RunnerLink>(useAttemptGuard(attemptId), {
    saved(result) {
      if (result.ok) {
        setToReview(true);
        return;
      }
      setNotice(
        result.reason === 'cutoff'
          ? 'cutoff'
          : result.reason === 'conflict'
            ? 'conflict'
            : result.reason === 'failed'
              ? 'failed'
              : queue.getSnapshot().gaveUp
                ? 'gaveUp'
                : 'offline',
      );
    },
  });
  const review = () => {
    setNotice(null);
    void reviewWhenSaved(queue, page);
  };

  // Checked on every render. The page above shows the refusal.
  if (!entry.allowed && !snap.wiped) return null;
  if (blocked) return <Blocked reason={blocked} />;
  if (snap.wiped) {
    return (
      <div className="flex flex-col gap-3">
        <p role="alert">
          Your answers on this page were cleared, because you were signed out or this attempt is no
          longer yours to open. Any that were not confirmed as saved may not be saved.
        </p>
        <p>
          <ButtonLink href="/assessments">Back to My assessments</ButtonLink>
        </p>
      </div>
    );
  }
  // The attempt ended and nothing more can be saved. This says so, and links to the result, which
  // works even if moving there is slow or fails. It does not say what counted: the result does.
  if (snap.stopped) {
    return (
      <div className="flex flex-col gap-3">
        <p role="alert">This attempt has ended. Nothing more can be saved on this page.</p>
        <p>
          <ButtonLink variant="primary" href={resultPath(attemptId)}>
            See what counted on the result page
          </ButtonLink>
        </p>
      </div>
    );
  }
  // From the first frame, before the effects that end it.
  if (accepted) return <AcceptedHandIn attemptId={attemptId} />;

  return (
    <div className="flex w-full min-w-0 max-w-3xl flex-col gap-5">
      <Card title={view.title}>
        <div className="flex flex-col gap-2">
          <p>
            If an answer isn&apos;t marked Saved, it may not count. Closing or reloading this page
            loses unsaved changes.
          </p>
          {/* The line above already says an answer may not count. This says only what is
              different: whether saving carries on by itself, or has stopped until the person
              acts. */}
          {snap.dirty &&
            !afterCutoff &&
            (snap.failure !== null || snap.gaveUp ? (
              <p>
                Going to another page in this tab keeps your unsaved answers, but they are not being
                saved now. Use Try saving again.
              </p>
            ) : (
              <p>
                Going to another page in this tab keeps your unsaved answers while we keep trying to
                save them.
                {snap.saving || snap.uncertain
                  ? ' Your latest answers may not be saved or count yet.'
                  : ''}
              </p>
            ))}
          {view.content.instructions && (
            <p className="wrap-anywhere whitespace-pre-wrap">{view.content.instructions}</p>
          )}
          {view.content.scenario && (
            <p className="wrap-anywhere whitespace-pre-wrap">{view.content.scenario}</p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-2">
            <TimerBadge countdown={countdown} />
            <p>{saveStatus(snap, online, afterCutoff)}</p>
            <p role="status" className="sr-only">
              {announcement}
            </p>
          </div>
          {(countdown.expired || afterCutoff) && !snap.closed && (
            <p role="alert">
              {afterCutoff
                ? timeUpText(snap.dirty || snap.uncertain)
                : 'Time is up. We are finishing your last save, then showing what counted.'}
            </p>
          )}
          {snap.refused === 'limit' && (
            <p role="alert">
              This page holds as many answers as it can, so that answer was not taken. Nothing you
              entered has been dropped.
            </p>
          )}
          {(snap.retrying || snap.failure !== null) && !afterCutoff && (
            <div>
              <Button
                size="sm"
                onFocus={() => (retryFocused.current = true)}
                onBlur={() => (retryFocused.current = false)}
                onClick={() => queue.retryNow()}
              >
                {snap.failure !== null ? 'Try saving again' : 'Try saving again now'}
              </Button>
            </div>
          )}
        </div>
      </Card>

      {item ? (
        <Card>
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2
                ref={heading}
                tabIndex={-1}
                className="font-mono text-xs font-medium tracking-wide text-ink-muted uppercase"
              >
                Question {index + 1} of {items.length}
              </h2>
              {isChoiceItem(item) && (
                <p className="text-[0.8125rem] text-ink-muted">
                  {snap.status[item.id]
                    ? labelFor(snap.status[item.id] ?? 'saved')
                    : 'Not answered'}
                </p>
              )}
            </div>
            <QuestionFields
              key={item.id}
              item={item}
              answer={snap.answers[item.id] ?? null}
              disabled={frozen}
              onChange={(answer) => queue.edit(item.id, answer)}
            />
            {!isChoiceItem(item) && (
              <p>
                <TextLink href="/assessments">Back to My assessments</TextLink>
              </p>
            )}
            {notice && stillTrue(notice, snap) && (
              <p role="alert">{noticeText(notice, snap, afterCutoff)}</p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex gap-2">
                <Button disabled={index === 0} onClick={() => move(index - 1)}>
                  Back
                </Button>
                {/* On the last question the way forward is "Review answers", so no dead Next. */}
                {index < items.length - 1 && <Button onClick={() => move(index + 1)}>Next</Button>}
              </div>
              {/* Off after the cutoff, but not `disabled`, so keyboard focus is not lost. A click
                  that gets through a late update is stopped by the queue, which checks the live
                  cutoff and settles with "cutoff". */}
              <Button
                variant="primary"
                disabled={snap.closed !== null}
                aria-disabled={afterCutoff ? true : undefined}
                onClick={() => (afterCutoff ? undefined : review())}
              >
                Review answers
              </Button>
            </div>
          </div>
        </Card>
      ) : (
        <Card>
          <p>This assessment has no questions yet.</p>
        </Card>
      )}

      {snap.conflicts.length > 0 && (
        <Card
          title="These answers differ from a saved version"
          description={
            afterCutoff
              ? 'Another window saved a different answer. Time is up, so nothing more can be saved.'
              : 'Another window saved a different answer. Choose which to keep for each question.'
          }
        >
          <ul className="flex flex-col gap-4">
            {snap.conflicts.map((conflict) => {
              const position = items.findIndex((entry) => entry.id === conflict.id);
              const entry = items[position];
              if (!entry) return null;
              const text = (answer: Answer | null) => {
                const chosen = chosenText(entry, answer);
                return chosen.length > 0 ? chosen.join(', ') : 'Unanswered';
              };
              return (
                <li key={conflict.id} className="min-w-0 wrap-anywhere">
                  <p className="font-medium">Question {position + 1}</p>
                  <p>Your version: {text(conflict.mine)}</p>
                  <p>Saved version: {text(conflict.saved)}</p>
                  {!afterCutoff && (
                    <ActionRow className="mt-2">
                      <Button
                        aria-label={`Use saved answer for question ${position + 1}`}
                        {...(conflict === snap.conflicts[0] ? { 'data-conflict-first': '' } : {})}
                        onClick={() => {
                          resolving.current = true;
                          queue.useSaved(conflict.id);
                        }}
                      >
                        Use saved
                      </Button>
                      <Button
                        aria-label={`Keep my answer for question ${position + 1}`}
                        onClick={() => {
                          resolving.current = true;
                          queue.keepMine(conflict.id);
                        }}
                      >
                        Keep mine
                      </Button>
                    </ActionRow>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <nav aria-label="Questions">
        <ol className="flex flex-wrap gap-2">
          {items.map((entry, position) => {
            const status = snap.status[entry.id];
            return (
              <li key={entry.id}>
                <Button
                  size="sm"
                  variant={position === index ? 'primary' : 'secondary'}
                  aria-current={position === index ? 'step' : undefined}
                  aria-label={`Question ${position + 1}, ${
                    !isChoiceItem(entry)
                      ? 'not available'
                      : status
                        ? labelFor(status).toLowerCase()
                        : 'not answered'
                  }`}
                  onClick={() => move(position)}
                >
                  {position + 1}
                </Button>
              </li>
            );
          })}
        </ol>
      </nav>
    </div>
  );
}
