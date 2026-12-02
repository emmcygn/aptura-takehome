import { Badge, Button, ButtonLink, Card, CardSkeleton, Loading, type BadgeTone } from '@aptura/ui';
import { useEffect, useRef, useState } from 'react';
import type { PageProps } from '../../pages';
import {
  applicationPath,
  attemptPath,
  errorText,
  isPermanent,
  useDelivery,
  useLoaded,
  sendGuarded,
  type Delivery,
  type Guard,
  type ResultView,
} from './delivery-api';
import { formatTime, formatWhen, isUuid, safePath } from './format';
import { usePageLink, type PageLink } from './page-link';
import {
  ACCEPTED,
  AnswerList,
  HandInMaybe,
  LoadFailure,
  LostAnswersNotice,
  Unavailable,
  useAccepted,
  useAttemptGuard,
  usePageFocus,
  useQueueObserver,
} from './parts';
import { AskForReview } from './human-review';

const POLL_MS = 2_000;
const GIVE_UP_MS = 60_000;

const headings: Record<ResultView['attempt']['state'], string> = {
  open: 'This attempt is still open',
  access_ended: 'Your access ended',
  waiting: 'Waiting for your result',
  passed: 'Passed',
  not_passed: 'Not passed',
  no_result: 'No result',
  cancelled: 'Cancelled',
};

const reasons = {
  handed_in: 'You handed in your answers.',
  time_limit: 'Time ran out.',
  access_ended: 'Your access to this assessment ended. Your saved answers are shown below.',
  ops_ended: 'The Aptura team ended this attempt.',
  consent_withdrawn: 'Consent for this project test was withdrawn, so the attempt ended.',
} as const;

/** A short tag beside the heading, so the outcome reads at a glance. */
const tags: Record<ResultView['attempt']['state'], [BadgeTone, string]> = {
  open: ['info', 'In progress'],
  access_ended: ['neutral', 'Closed'],
  waiting: ['info', 'Pending'],
  passed: ['success', 'Pass'],
  not_passed: ['danger', 'Fail'],
  no_result: ['neutral', 'Not marked'],
  cancelled: ['neutral', 'Does not count'],
};

const nextActor: Record<ResultView['next'], string> = {
  expert: 'It’s over to you. Your options are below.',
  ops: 'The Aptura team will look at this next. You don’t need to do anything.',
  system: 'This updates on its own. You don’t need to do anything.',
  nobody: 'There’s nothing more to do here.',
};

/** What the expert should read under "What happens next". The retry line says it better. */
function nextText(view: ResultView, canRetry: boolean) {
  if (view.next === 'expert' && view.attempt.state === 'open') return 'Carry on answering.';
  if (view.next === 'expert' && canRetry) {
    return view.retryAt ? null : 'You can take this assessment again.';
  }
  return nextActor[view.next];
}

function stateText(view: ResultView) {
  switch (view.attempt.state) {
    case 'passed':
      return 'You passed this assessment.';
    case 'not_passed':
      return 'You did not pass this time.';
    case 'waiting':
      return 'Your answers are in. The result is not ready yet.';
    case 'no_result':
      return 'This attempt ended without a result, so nothing was marked.';
    case 'cancelled':
      return 'This attempt was cancelled and does not count.';
    case 'access_ended':
      return 'You can no longer continue this attempt.';
    case 'open':
      return 'You can still answer the questions.';
  }
}

export default function ResultPage({ params }: PageProps) {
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
      <ResultLoader key={id} attemptId={id} />
    </>
  );
}

function ResultLoader({ attemptId }: { attemptId: string }) {
  const { delivery } = useDelivery();
  const guard = useAttemptGuard(attemptId);
  const focus = usePageFocus();
  const { state, epoch, reload } = useLoaded(
    (signal) => delivery.getResult.mutate({ attemptId }, { signal }),
    attemptId,
    guard,
  );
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
      <Loading label="Loading your result…">
        <CardSkeleton />
      </Loading>
    );
  }
  return (
    <div ref={focus.watch} className="contents">
      <ResultBody key={epoch} attemptId={attemptId} first={state.data} />
    </div>
  );
}

type ResultLink = { loaded: (view: ResultView) => void; failed: (message: string) => void };
/** Everything a check may hold while it waits (see `page-link.ts`). */
type Check = {
  delivery: Delivery;
  guard: Guard;
  attemptId: string;
  page: PageLink<ResultLink>;
  run: { busy: boolean };
};

async function checkAgain({ delivery, guard, attemptId, page, run }: Check) {
  if (run.busy) return;
  run.busy = true;
  try {
    const sent = await sendGuarded(guard, (options) =>
      delivery.getResult.mutate({ attemptId }, options),
    );
    if (sent.status === 'ok') page.current?.loaded(sent.value);
    else if (sent.status === 'failed') page.current?.failed(errorText(sent.error));
  } finally {
    run.busy = false;
  }
}

/** A permanent ending never goes back, so an older reply cannot replace it. */
function later(known: ResultView, next: ResultView) {
  return isPermanent(known.attempt.state) && !isPermanent(next.attempt.state) ? known : next;
}

function ResultBody({ attemptId, first }: { attemptId: string; first: ResultView }) {
  const { delivery } = useDelivery();
  const guard = useAttemptGuard(attemptId);
  // The newest copy. A fresh `first`, from the page being shown again, replaces one from a check.
  const [held, setHeld] = useState({ first, view: first });
  let current = held;
  if (held.first !== first) {
    current = { first, view: later(held.view, first) };
    setHeld(current);
  }
  const { view } = current;
  // Every accepted reply that shows how the attempt stands goes to the attempt's queue, if it has
  // one: its first load, each poll and Check again. Refused and stale replies never get this far.
  // It is told in an effect, so nothing happens while rendering and nothing happens while hidden.
  // It never makes a queue, and nothing in it is treated as saved.
  const toQueue = useQueueObserver(attemptId);
  useEffect(() => {
    toQueue(view.attempt);
  }, [toQueue, view]);
  const [givenUp, setGivenUp] = useState<string | null>(null);
  const [problem, setProblem] = useState('');
  const [run] = useState(() => ({ busy: false }));
  const checkFocused = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const updating = view.application?.state === 'updating';
  // Automatic marking is running. Marking by a person takes too long to sit and wait for.
  const marking = view.attempt.state === 'waiting' && view.next === 'system';
  const pending = updating || marking;
  // Each stage gets its own minute. Moving from marking to updating starts the wait again.
  const stage = updating ? 'updating' : marking ? 'marking' : 'done';
  const stalled = givenUp === stage;

  useEffect(() => {
    heading.current?.focus();
  }, []);
  // The Check again button is gone once the stage moves on. Keep focus on something that is here.
  useEffect(() => {
    if (checkFocused.current) {
      checkFocused.current = false;
      heading.current?.focus();
    }
  }, [stage]);

  const page = usePageLink<ResultLink>(guard, {
    loaded(next) {
      setHeld((known) => ({ ...known, view: later(known.view, next) }));
      setProblem('');
    },
    failed: setProblem,
  });
  const refresh = () => void checkAgain({ delivery, guard, attemptId, page, run });

  // A hand-in was accepted, but this copy is from before it. Read the attempt again, once. It has
  // its own `run`, so a check sent before the hand-in was accepted cannot take its place.
  const acceptedOnly = useAccepted(attemptId) && !isPermanent(view.attempt.state);
  const [acceptedRun] = useState(() => ({ busy: false, sent: false }));
  useEffect(() => {
    if (!acceptedOnly || acceptedRun.sent) return;
    acceptedRun.sent = true;
    void checkAgain({ delivery, guard, attemptId, page, run: acceptedRun });
  }, [acceptedOnly, acceptedRun, delivery, guard, attemptId, page]);
  // What was being used may have gone with the change. Only then does focus move.
  useEffect(() => {
    if (document.activeElement === document.body) heading.current?.focus();
  }, [acceptedOnly]);

  // Check every 2 seconds for a minute while the result or the application catches up.
  useEffect(() => {
    if (!pending || stalled) return;
    const poll = setInterval(
      () => void checkAgain({ delivery, guard, attemptId, page, run }),
      POLL_MS,
    );
    const giveUp = setTimeout(() => setGivenUp(stage), GIVE_UP_MS);
    return () => {
      clearInterval(poll);
      clearTimeout(giveUp);
    };
  }, [pending, stalled, stage, delivery, guard, attemptId, page, run]);

  // None of the old copy is shown: not its state, its answers or its way back to the questions.
  if (acceptedOnly) {
    return (
      <div className="flex w-full min-w-0 max-w-3xl flex-col gap-5">
        <Card title={view.title}>
          <div className="flex flex-col gap-2">
            <h3
              ref={heading}
              tabIndex={-1}
              className="font-heading text-[1.625rem] leading-tight tracking-[-0.01em]"
            >
              {ACCEPTED}
            </h3>
            {problem && <p role="alert">{problem}</p>}
            <div>
              <Button onClick={refresh}>Check again</Button>
            </div>
          </div>
        </Card>
        <p>
          <ButtonLink href="/assessments">My assessments</ButtonLink>
        </p>
      </div>
    );
  }

  const progress = view.attempt;
  const retry = safePath(view.startPath);
  const reason = progress.endReason ? reasons[progress.endReason] : null;
  // Nothing counts in a cancelled attempt, or one that ended without a result.
  const label = ['waiting', 'passed', 'not_passed'].includes(progress.state)
    ? 'Answers that counted'
    : 'Saved answers';
  const counted =
    progress.savedAt === null
      ? 'No saved answers to show.'
      : `${label}: revision ${progress.revision}, saved at ${formatTime(progress.savedAt)}.`;

  const showRetry = retry !== null && progress.state !== 'open';
  const next = nextText(view, showRetry);

  return (
    <div className="flex w-full min-w-0 max-w-3xl flex-col gap-5">
      <Card title={view.title}>
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <h3
              ref={heading}
              tabIndex={-1}
              className="font-heading text-[1.625rem] leading-tight tracking-[-0.01em]"
            >
              {headings[progress.state]}
            </h3>
            <Badge tone={tags[progress.state][0]}>{tags[progress.state][1]}</Badge>
          </div>
          <p>{stateText(view)}</p>
          {view.marks && (
            <p data-testid="marks">
              You scored {view.marks.percent}%. The pass mark is {view.marks.passMark}%.
            </p>
          )}
          {view.heldForReview && progress.state === 'waiting' && view.next === 'ops' && (
            <p data-testid="held-for-review">
              A person on the Aptura team checks every fail on this quiz before it’s shared, so
              there’s no score yet. You’ll see your result here once they’ve checked it.
            </p>
          )}
          {progress.state === 'not_passed' && view.heldForReview && (
            <p>A person on the Aptura team checked this result before it was shared.</p>
          )}
          {progress.state === 'not_passed' && <AskForReview title={view.title} />}
          {reason && <p className="text-ink-muted">{reason}</p>}
          {view.feedback && <p className="whitespace-pre-wrap wrap-anywhere">{view.feedback}</p>}
        </div>
        <div
          className="mt-4 flex flex-col gap-2 border-t border-line pt-4"
          data-testid="result-next"
        >
          <h4 className="text-sm font-medium text-ink-muted">What happens next</h4>
          {next && <p>{next}</p>}
          {marking && (
            <p role="status">
              {stalled
                ? 'Your answers are safe. Marking is taking longer than usual.'
                : 'Your answers are being marked.'}
            </p>
          )}
          {marking && !updating && stalled && (
            <div>
              <Button
                onFocus={() => (checkFocused.current = true)}
                onBlur={() => (checkFocused.current = false)}
                onClick={refresh}
              >
                Check again
              </Button>
            </div>
          )}
          {!view.application && problem && <p role="alert">{problem}</p>}
          {progress.state === 'open' && <HandInMaybe attemptId={attemptId} />}
          {progress.state === 'open' && (
            <p>
              <ButtonLink href={attemptPath(attemptId)}>Continue answering</ButtonLink>
            </p>
          )}
          {view.retryAt && <p>You can try again after {formatWhen(view.retryAt)}.</p>}
          {showRetry && (
            <div className="flex flex-wrap gap-2">
              <ButtonLink variant="primary" href={retry}>
                Try again
              </ButtonLink>
            </div>
          )}
        </div>
      </Card>

      {view.application && (
        <Card title="Your application">
          <div className="flex flex-col gap-2">
            {updating ? (
              stalled ? (
                <>
                  <p role="status">
                    Your result is saved. Your application is taking longer to update.
                  </p>
                  <div>
                    <Button
                      onFocus={() => (checkFocused.current = true)}
                      onBlur={() => (checkFocused.current = false)}
                      onClick={refresh}
                    >
                      Check again
                    </Button>
                  </div>
                </>
              ) : (
                <p role="status">Your result is saved. Your application is updating.</p>
              )
            ) : (
              <p role="status">Your application is up to date.</p>
            )}
            {problem && <p role="alert">{problem}</p>}
            <p>
              <ButtonLink href={applicationPath(view.application.id)}>View application</ButtonLink>
            </p>
          </div>
        </Card>
      )}

      <Card title="Your answers">
        <div className="flex flex-col gap-3">
          <p className="text-sm text-ink-muted">{counted}</p>
          {progress.savedAt !== null && (
            <AnswerList content={view.content} answers={progress.answers} />
          )}
        </div>
      </Card>
      <p>
        <ButtonLink href="/assessments">My assessments</ButtonLink>
      </p>
    </div>
  );
}
