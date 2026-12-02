import { ActionRow, Button, ButtonLink, Card, CardSkeleton, Loading } from '@aptura/ui';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  applicationPath,
  attemptPath,
  errorText,
  isFinalError,
  newRequestId,
  resultPath,
  useDelivery,
  useGo,
  useLoaded,
  sendGuarded,
  type Delivery,
  type ExtraTime,
  type StartTarget,
  type StartView,
} from './delivery-api';
import { makeSafeStore, usePageLink, type PageLink, type SafeStore } from './page-link';
import { formatDay, formatDuration, formatHours, formatWhen } from './format';
import { EXTRA_TIME_OPEN } from './extra-time-open';
import {
  AcceptedHandIn,
  LoadFailure,
  NewestAttemptCheck,
  useAccepted,
  useGuard,
  usePageFocus,
  useRefreshWhenAccepted,
} from './parts';
import type { Guard } from './delivery-api';
import { REVIEW_EMAIL } from './human-review';

/** Said in place of every extra-time button and status while `EXTRA_TIME_OPEN` is off. */
const EXTRA_TIME_CLOSED =
  "You can't ask for extra time here yet. If extra time has already been approved, it's included in the time shown.";

type Assessment = NonNullable<StartView['assessment']>;
type Blocked = Extract<StartView['state'], { status: 'blocked' }>['reason'];

const blocked: Record<Blocked, string> = {
  not_found: 'This assessment is not available to you. Open it from your application.',
  account_blocked:
    'Your account cannot start assessments right now. Next step: the Aptura team. Contact them for help.',
  application_closed:
    'This application is closed, so you cannot start this assessment. Nothing more is needed from you.',
  step_locked: 'Finish the earlier steps in your application first. Next step: you.',
  step_done: 'This step is already complete. Nothing more is needed from you.',
  result_pending:
    'Your answers are in and a result is pending. Next step: the Aptura team or the system. You do not need to do anything.',
  project_not_active:
    'This project is not taking this assessment right now. Next step: the project team.',
  consent_required:
    'You need to accept the project offer or invitation first. Next step: you, from the project.',
  requirement_changed:
    'This requirement has changed. Open the latest link from your application or project.',
  assessment_not_published: 'This assessment is not ready yet. Next step: the Aptura team.',
  already_passed: 'You already have a valid pass for this. Nothing more is needed from you.',
  result_updating:
    'Your result is saved and your application is updating. Next step: it happens automatically. Check back soon.',
  version_not_available:
    'This assessment needs an update before anyone can take it. Next step: the Aptura team. Contact them for help.',
};

const kindName = {
  quiz: 'Quiz',
  written: 'Written assessment',
  video_interview: 'Video interview',
};

function rules(assessment: Assessment) {
  const { rules: limits, timeLimitWithExtraSeconds, attemptsLeft } = assessment;
  const lines: string[] = [
    `${assessment.itemCount} ${assessment.itemCount === 1 ? 'question' : 'questions'}`,
  ];
  if (limits.timeLimitSeconds === null) lines.push('No time limit');
  else {
    const base = formatDuration(limits.timeLimitSeconds);
    lines.push(
      timeLimitWithExtraSeconds !== null && timeLimitWithExtraSeconds > limits.timeLimitSeconds
        ? `Time limit ${base}, ${formatDuration(timeLimitWithExtraSeconds)} with your extra time`
        : `Time limit ${base}`,
    );
  }
  lines.push(`Pass mark ${limits.passScore}%`);
  lines.push(
    limits.maxAttempts === null
      ? 'Unlimited tries'
      : `Up to ${limits.maxAttempts} ${limits.maxAttempts === 1 ? 'try' : 'tries'} in total, including project tests that use this assessment`,
  );
  if (attemptsLeft !== null) {
    lines.push(`${attemptsLeft} ${attemptsLeft === 1 ? 'try' : 'tries'} left`);
  }
  lines.push(
    limits.retakeCooldownHours
      ? `${formatHours(limits.retakeCooldownHours)} wait between tries`
      : 'No wait between tries',
  );
  lines.push(
    limits.resultValidDays === null
      ? 'A pass does not expire'
      : `A pass lasts ${limits.resultValidDays} ${limits.resultValidDays === 1 ? 'day' : 'days'}`,
  );
  return lines;
}

/** IDs in capital or small letters mean the same thing, so the page and its gate use small ones. */
function lowerTarget(target: StartTarget): StartTarget {
  if (target.kind === 'application_step') {
    return { ...target, applicationStepId: target.applicationStepId.toLowerCase() };
  }
  return {
    ...target,
    projectId: target.projectId.toLowerCase(),
    assessmentId: target.assessmentId.toLowerCase(),
    consent: { ...target.consent, id: target.consent.id.toLowerCase() },
  };
}

export function StartPanel({ target: given }: { target: StartTarget }) {
  const { delivery } = useDelivery();
  const target = lowerTarget(given);
  const key = JSON.stringify(target);
  const guard = useGuard(`start:${key}`);
  const focus = usePageFocus();
  const { state, epoch, reload, refresh, replace } = useLoaded(
    (signal) => delivery.getStart.mutate({ target }, { signal }),
    key,
    guard,
  );
  useRefreshWhenAccepted(refresh);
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
      <Loading label="Checking availability…">
        <CardSkeleton />
      </Loading>
    );
  }
  const newest = state.data.latestAttemptId?.toLowerCase();
  return (
    <div ref={focus.watch} className="contents">
      {newest && (
        <NewestAttemptCheck key={newest} attemptId={newest} view={state.data} start={guard} />
      )}
      <StartBody key={epoch} target={target} view={state.data} replace={replace} guard={guard} />
    </div>
  );
}

/** An attempt this view calls open. The view can be from before its hand-in was accepted. */
function OpenAttempt(props: { attemptId: string; text: string; action: string }) {
  if (useAccepted(props.attemptId)) return <AcceptedHandIn attemptId={props.attemptId} />;
  return (
    <div className="flex flex-col gap-2">
      <p>{props.text}</p>
      <p>
        <ButtonLink variant="primary" href={attemptPath(props.attemptId)}>
          {props.action}
        </ButtonLink>
      </p>
    </div>
  );
}

function Status({ view }: { view: StartView }) {
  const { state } = view;
  const latest = view.latestAttemptId;
  switch (state.status) {
    case 'ready':
      return null;
    case 'resume':
      return (
        <OpenAttempt
          attemptId={state.attemptId}
          text="You have an attempt in progress. Next step: you. Carry on where you left off."
          action="Continue your attempt"
        />
      );
    case 'other_attempt_open':
      return (
        <OpenAttempt
          attemptId={state.attemptId}
          text="You have another attempt open for this assessment. Finish it first. Next step: you."
          action="Continue the open attempt"
        />
      );
    case 'cooldown':
      return (
        <p>You can try again after {formatWhen(state.retryAt)}. Next step: you, after that time.</p>
      );
    case 'ops_required':
      return (
        <div className="flex flex-col gap-2">
          <p>
            {state.reason === 'no_attempts_left'
              ? 'You have used all your tries. Next step: the Aptura team. Contact them if you need another try.'
              : 'Your access to this attempt has ended. Next step: the Aptura team. Contact them for help.'}
          </p>
          {state.attemptId && (
            <p>
              <ButtonLink href={resultPath(state.attemptId)}>Read your saved answers</ButtonLink>
            </p>
          )}
        </div>
      );
    case 'blocked':
      return (
        <div className="flex flex-col gap-2">
          <p>{blocked[state.reason]}</p>
          {latest && (
            <p>
              <ButtonLink href={resultPath(latest)}>See your latest result</ButtonLink>
            </p>
          )}
        </div>
      );
  }
}

/** One ID per intended request. A lost reply keeps it, so the retry cannot do it twice. */
type RequestIds = { start: string | null; extra: string | null };
type StartFacts = { startError: string; extraError: string; toAttempt: string | null };
type ExtraTimeView = NonNullable<StartView['assessment']>['extraTime'];
type StartLink = {
  replaced: (view: StartView) => void;
  asked: (extraTime: ExtraTimeView) => void;
};
/** Everything Start's requests may hold while they wait (see `page-link.ts`). */
type StartJob = {
  guard: Guard;
  ids: RequestIds;
  facts: SafeStore<StartFacts>;
  page: PageLink<StartLink>;
};

async function sendStart({
  delivery,
  guard,
  target,
  ids,
  facts,
  page,
}: StartJob & { delivery: Delivery; target: StartTarget }) {
  facts.set({ startError: '' });
  ids.start ??= newRequestId();
  const requestId = ids.start;
  // A start that hangs is given up on, and the same ID is kept for the next press. A reply from
  // before a refusal is not used, and keeps the ID too: sending it again cannot start two.
  const sent = await sendGuarded(guard, (options) =>
    delivery.start.mutate({ target, requestId }, options),
  );
  if (sent.status === 'ok') {
    ids.start = null;
    if (sent.value.attemptId) facts.set({ toAttempt: sent.value.attemptId });
    // If the page is hidden, it loads the newest view itself when it is shown again.
    else page.current?.replaced(sent.value.start);
  } else if (sent.status === 'refused') {
    ids.start = null;
  } else if (sent.status === 'failed') {
    if (isFinalError(sent.error)) ids.start = null;
    const again = ids.start ? 'Press Start again. It will not start a second attempt.' : '';
    facts.set({ startError: `${errorText(sent.error)} ${again}`.trim() });
  }
}

async function sendExtraTime({
  extraTime,
  guard,
  assessmentId,
  ids,
  facts,
  page,
}: StartJob & { extraTime: ExtraTime; assessmentId: string }) {
  facts.set({ extraError: '' });
  ids.extra ??= newRequestId();
  const requestId = ids.extra;
  const sent = await sendGuarded(guard, (options) =>
    extraTime.request.mutate({ assessmentId, requestId }, options),
  );
  if (sent.status === 'ok') {
    ids.extra = null;
    page.current?.asked(sent.value);
  } else if (sent.status === 'refused') {
    ids.extra = null;
  } else if (sent.status === 'failed') {
    if (isFinalError(sent.error)) ids.extra = null;
    facts.set({ extraError: errorText(sent.error) });
  }
}

function StartBody({
  target,
  view,
  replace,
  guard,
}: {
  target: StartTarget;
  view: StartView;
  replace: (view: StartView) => void;
  guard: Guard;
}) {
  const { delivery, extraTime } = useDelivery();
  const go = useGo();
  const [ids] = useState<RequestIds>(() => ({ start: null, extra: null }));
  const [facts] = useState(() =>
    makeSafeStore<StartFacts>({ startError: '', extraError: '', toAttempt: null }),
  );
  const { startError, extraError, toAttempt } = useSyncExternalStore(
    facts.subscribe,
    facts.getSnapshot,
  );
  const [focusNext, setFocusNext] = useState(false);
  // Moving on is an effect, so it happens only while this page is showing: not while the shell has
  // it hidden (it waits), and not if the person has left (it never happens).
  useEffect(() => {
    if (toAttempt) go(attemptPath(toAttempt));
  }, [toAttempt, go]);
  const next = useRef<HTMLDivElement>(null);
  // Start can be refused, and then its button is gone. Put focus on what to do instead.
  useEffect(() => {
    if (!focusNext) return;
    next.current?.focus();
    setFocusNext(false);
  }, [focusNext, view]);
  // What the expert just asked for, kept only until the server sends a newer view.
  const [asked, setAsked] = useState<{ from: StartView; value: ExtraTimeView } | null>(null);
  const assessment = view.assessment;
  const extra = asked?.from === view ? asked.value : (assessment?.extraTime ?? null);

  const page = usePageLink<StartLink>(guard, {
    replaced(next) {
      replace(next);
      setFocusNext(true);
    },
    asked: (value) => setAsked({ from: view, value }),
  });
  const start = () => void sendStart({ delivery, guard, target, ids, facts, page });
  const askForTime = () => {
    if (assessment) {
      void sendExtraTime({ extraTime, guard, assessmentId: assessment.id, ids, facts, page });
    }
  };

  if (!assessment) {
    return (
      <Card title="Assessment">
        <Status view={view} />
        {view.state.status === 'ready' && <p>This assessment is not available to you.</p>}
      </Card>
    );
  }

  const timed = assessment.rules.timeLimitSeconds !== null;
  const canAsk = timed && view.state.status !== 'blocked' && view.state.status !== 'ops_required';
  return (
    <div className="flex w-full min-w-0 max-w-3xl flex-col gap-5">
      <Card title={assessment.title} description={kindName[assessment.kind]}>
        <div className="flex flex-col gap-3">
          {assessment.instructions && (
            <p className="wrap-anywhere whitespace-pre-wrap">{assessment.instructions}</p>
          )}
          <ul className="list-disc pl-5">
            {rules(assessment).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {assessment.currentPass && (
            <p>
              {assessment.currentPass.expiresAt
                ? `You have passed this. Your pass lasts until ${formatDay(assessment.currentPass.expiresAt)}.`
                : 'You have passed this. Your pass does not expire.'}
            </p>
          )}
          <p>
            If an answer isn&apos;t marked Saved, it may not count. The timer keeps going if you
            leave.
          </p>
          {assessment.kind === 'quiz' && (
            <p data-testid="marking-notice">
              This quiz is marked automatically against fixed answers. If you think the marking is
              wrong, you can ask a person to review your result.
            </p>
          )}
        </div>
      </Card>

      <Card title="What to do next">
        <div ref={next} tabIndex={-1} aria-live="polite" className="flex flex-col gap-3">
          <Status view={view} />
          {(view.state.status === 'ready' || view.applicationId) && (
            // One row, main action first, so the buttons line up instead of stacking at odd widths.
            <ActionRow data-testid="start-actions">
              {view.state.status === 'ready' && (
                <Button variant="primary" onClick={start}>
                  Start {kindName[assessment.kind].toLowerCase()}
                </Button>
              )}
              {view.applicationId && (
                <ButtonLink href={applicationPath(view.applicationId)}>
                  View your application
                </ButtonLink>
              )}
            </ActionRow>
          )}
          {startError && <p role="alert">{startError}</p>}
        </div>
      </Card>

      {timed && !EXTRA_TIME_OPEN && (
        <Card title="Extra time">
          <p>{EXTRA_TIME_CLOSED}</p>
        </Card>
      )}
      {canAsk && EXTRA_TIME_OPEN && (
        <Card title="Extra time">
          <div className="flex flex-col gap-2">
            {extra?.status === 'requested' && (
              <p role="status">
                Request received. Your request is with the Aptura team, and a person will set up
                your extra time and email you. Next step: the Aptura team.
              </p>
            )}
            {extra?.status === 'approved' && (
              <p>
                Extra time approved{extra.percent !== null ? `: ${extra.percent}% more` : ''}. The
                time limit above includes it.
              </p>
            )}
            {extra?.status === 'declined' && (
              <p>Your last request for extra time was declined. You can ask again.</p>
            )}
            {(extra === null || extra.status === 'none' || extra.status === 'declined') && (
              <div>
                <Button onClick={askForTime}>Ask for extra time</Button>
                <p className="mt-1 text-sm text-ink-muted">
                  You do not need to give a reason. Ask before you start.
                </p>
              </div>
            )}
            <p className="text-sm text-ink-muted">
              Need another adjustment? Email {REVIEW_EMAIL} before you start. You don&apos;t need to
              tell us why.
            </p>
            {extraError && <p role="alert">{extraError}</p>}
          </div>
        </Card>
      )}
    </div>
  );
}
