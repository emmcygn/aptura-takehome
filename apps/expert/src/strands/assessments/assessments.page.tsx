import { ActionRow, Button, ButtonLink, Card, CardSkeleton, EmptyState, Loading } from '@aptura/ui';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  opportunitiesPath,
  attemptPath,
  resultPath,
  cancelWhenChanged,
  errorText,
  isPermanent,
  reasonText,
  useDelivery,
  withTimeout,
  type Delivery,
  type Guard,
  type MyAssessments,
  type Progress,
} from './delivery-api';
import { formatWhen, safePath } from './format';
import { makeSafeStore, usePageLink, type PageLink, type SafeStore } from './page-link';
import {
  ACCEPTED,
  FocusedError,
  LostAnswersNotice,
  SignedOut,
  useAccepted,
  useAcceptedCount,
  useEndingObserver,
  useGuard,
  usePageFocus,
  useRefreshWhenAccepted,
} from './parts';
import { TierNotice } from './human-review';

const kindName = {
  quiz: 'Quiz',
  written: 'Written assessment',
  video_interview: 'Video interview',
};

const stepLabel = {
  locked: 'Locked. Finish the earlier steps first.',
  available: 'Ready to start',
  in_progress: 'In progress',
  passed: 'Passed',
  failed: 'Not passed',
  waived: 'Not needed',
} as const;

const attemptLabel: Record<Progress['state'], string> = {
  open: 'In progress',
  access_ended: 'Access ended',
  waiting: 'Waiting for a result',
  passed: 'Passed',
  not_passed: 'Not passed',
  no_result: 'No result',
  cancelled: 'Cancelled',
};

type Rows = {
  steps: MyAssessments['steps'];
  attempts: MyAssessments['attempts'];
  nextCursor: string | null;
};

/** Adds a page to what is on screen, leaving out anything already shown. */
function addPage(rows: Rows, page: MyAssessments): Rows {
  const steps = new Set(rows.steps.map((step) => step.applicationStepId));
  const attempts = new Set(rows.attempts.map((attempt) => attempt.attemptId));
  return {
    steps: [...rows.steps, ...page.steps.filter((step) => !steps.has(step.applicationStepId))],
    attempts: [
      ...rows.attempts,
      ...page.attempts.filter((attempt) => !attempts.has(attempt.attemptId)),
    ],
    nextCursor: page.nextCursor,
  };
}

const NO_ROWS: Rows = { steps: [], attempts: [], nextCursor: null };
const OUT_OF_DATE = 'A hand-in was just accepted, so this list may be out of date.';
const NOT_KNOWN = 'Status not known yet. Retry to check.';

/** The request on its way, and whether it is for the next page. */
type Run = { active: AbortController | null; more: boolean };
type ListLink = {
  /** `accepted` is the count of accepted hand-ins when this page was asked for. */
  loaded: (epoch: number, page: MyAssessments, isMore: boolean, accepted: number) => void;
  failed: (epoch: number, message: string, isMore: boolean) => void;
};

/**
 * Outside the component, so it holds no rows while it waits (see `page-link.ts`). It replaces any
 * request already on its way, and stops at once if the page is refused, hidden or left.
 */
async function loadList({
  delivery,
  guard,
  run,
  facts,
  page,
  accepted,
  cursor,
}: {
  delivery: Delivery;
  guard: Guard;
  run: Run;
  facts: SafeStore<{ busy: boolean }>;
  page: PageLink<ListLink>;
  /** The count of accepted hand-ins, read when the request is sent. */
  accepted: { getSnapshot: () => number };
  /** Null for the first page. */
  cursor: string | null;
}) {
  run.active?.abort();
  const { gate } = guard;
  const { epoch } = gate.getSnapshot();
  if (!gate.accepts(epoch)) return;
  const count = accepted.getSnapshot();
  const isMore = cursor !== null;
  const controller = new AbortController();
  run.active = controller;
  run.more = isMore;
  facts.set({ busy: true });
  const stopWatching = cancelWhenChanged(gate, epoch, controller);
  try {
    const next = await withTimeout(
      (options) => delivery.listMine.query(cursor === null ? {} : { cursor }, options),
      controller.signal,
    );
    if (controller.signal.aborted || !gate.accepts(epoch)) return;
    page.current?.loaded(epoch, next, isMore, count);
  } catch (error) {
    if (controller.signal.aborted || !gate.accepts(epoch)) return;
    if (guard.refuse(error)) return;
    page.current?.failed(epoch, errorText(error), isMore);
  } finally {
    stopWatching();
    if (run.active === controller) {
      run.more = false;
      facts.set({ busy: false });
    }
  }
}

export default function Assessments() {
  return (
    <>
      <LostAnswersNotice />
      <AssessmentsList />
    </>
  );
}

function AttemptRow({ attempt }: { attempt: Rows['attempts'][number] }) {
  // A row can be from before the hand-in was accepted, so the fact comes first.
  const accepted = useAccepted(attempt.attemptId) && !isPermanent(attempt.state);
  const open = attempt.state === 'open' && !accepted;
  return (
    <li className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0 wrap-anywhere">
        <p className="font-medium">{attempt.title}</p>
        {accepted ? (
          <p className="text-ink-muted">{ACCEPTED}</p>
        ) : (
          <p className="text-ink-muted">
            {attemptLabel[attempt.state]}. Started {formatWhen(attempt.startedAt)}
            {attempt.endedAt ? `, ended ${formatWhen(attempt.endedAt)}` : ''}.
          </p>
        )}
      </div>
      <ButtonLink
        href={open ? attemptPath(attempt.attemptId) : resultPath(attempt.attemptId)}
        aria-label={`${open ? 'Continue' : 'View result of'} ${attempt.title}`}
      >
        {open ? 'Continue' : 'View result'}
      </ButtonLink>
    </li>
  );
}

function AssessmentsList() {
  const { delivery } = useDelivery();
  const guard = useGuard('mine');
  const focus = usePageFocus();
  // Read while rendering, so a refusal while the page was hidden shows from the first frame.
  const gateState = useSyncExternalStore(guard.gate.subscribe, guard.gate.getSnapshot);
  // Rows belong to the gate's epoch they were loaded in. That is checked on every render, so after
  // a refusal they are never shown again, even if Try again has opened the page.
  // `accepted` is how many hand-ins had been accepted when the oldest part of the list was asked for.
  const [list, setList] = useState<{ epoch: number; rows: Rows; accepted: number } | null>(null);
  const rows = list?.epoch === gateState.epoch && !gateState.refused ? list.rows : null;
  // A hand-in was accepted after this list was asked for, so it may be from before that.
  const accepted = useAcceptedCount();
  const outOfDate = list !== null && list.accepted < accepted.count;
  const [firstError, setFirstError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [moreError, setMoreError] = useState('');
  const [facts] = useState(() => makeSafeStore({ busy: false }));
  const { busy } = useSyncExternalStore(facts.subscribe, facts.getSnapshot);
  const [run] = useState<Run>(() => ({ active: null, more: false }));
  // Take rows from an older epoch out of state as well.
  useEffect(() => {
    setList((current) => (current?.epoch === gateState.epoch ? current : null));
    setFirstError('');
    setRefreshError('');
    setMoreError('');
  }, [gateState.epoch]);
  // This page may be the first to show that an attempt has ended, so its queue is told too. Without
  // this, the notice about answers that may not be saved might never show.
  const tellEnding = useEndingObserver();
  const page = usePageLink<ListLink>(guard, {
    loaded(epoch, next, isMore, count) {
      setList((current) => {
        if (!isMore) return { epoch, rows: addPage(NO_ROWS, next), accepted: count };
        if (current?.epoch !== epoch) return current;
        const older = Math.min(current.accepted, count);
        return { epoch, rows: addPage(current.rows, next), accepted: older };
      });
      for (const { attemptId, state } of next.attempts) tellEnding(attemptId, state);
    },
    failed(epoch, message, isMore) {
      if (isMore) setMoreError(`Could not load more. ${message}`);
      // Once a first page is on screen, a failed refresh must not replace it.
      else if (list?.epoch === epoch) setRefreshError(message);
      else setFirstError(message);
    },
  });

  // Starts again from the first page. A page still on its way from before is dropped.
  const first = useCallback(() => {
    setFirstError('');
    setRefreshError('');
    setMoreError('');
    // Asking again is the person's own request, so it may open the page after a refusal. It is
    // opened only then, so a refresh keeps the rows on the screen while it loads.
    if (guard.gate.getSnapshot().refused) guard.gate.reopen();
    void loadList({ delivery, guard, run, facts, page, accepted: accepted.store, cursor: null });
  }, [delivery, guard, run, facts, page, accepted.store]);

  const more = () => {
    const cursor = rows?.nextCursor;
    // A click while a page is already on its way does nothing, and is stopped here, before any
    // async work. The button is only `aria-disabled` while it loads, so it keeps keyboard focus.
    if (!cursor || run.more) return;
    setMoreError('');
    void loadList({ delivery, guard, run, facts, page, accepted: accepted.store, cursor });
  };

  // Opening the page afresh loads it. Showing it again after the shell hid it loads it again, unless
  // it was refused: only Try again, or opening it afresh, may open it after that.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current && guard.gate.getSnapshot().refused) return;
    opened.current = true;
    first();
    return () => run.active?.abort();
  }, [first, guard, run]);

  // A hand-in was just accepted, so the steps and rows here may be from before it. This is not the
  // person asking, so it never opens a refused page.
  useRefreshWhenAccepted(
    useCallback(() => {
      if (!guard.gate.getSnapshot().refused) first();
    }, [first, guard]),
  );

  if (gateState.refused && gateState.reason === 'signed_out') {
    return <SignedOut focus={focus} onRetry={first} />;
  }
  const failure = gateState.refused ? reasonText[gateState.reason ?? 'refused'] : firstError;
  if (failure) {
    return (
      <FocusedError
        focus={focus}
        title="Your assessments could not be loaded"
        message={failure}
        onRetry={first}
      />
    );
  }
  if (rows === null) {
    return (
      <Loading label="Loading your assessments…">
        <CardSkeleton />
      </Loading>
    );
  }
  const { steps, attempts } = rows;
  if (steps.length === 0 && attempts.length === 0 && rows.nextCursor === null) {
    const jobs = opportunitiesPath();
    return (
      <div className="flex w-full min-w-0 max-w-3xl flex-col gap-5">
        <EmptyState
          title="You have no assessments yet"
          titleAs="p"
          description="Assessments appear here when you apply for a role or join a project that asks for one."
          action={jobs ? <ButtonLink href={jobs}>Browse opportunities</ButtonLink> : undefined}
        />
        <TierNotice />
      </div>
    );
  }
  return (
    <div ref={focus.watch} className="flex w-full min-w-0 max-w-3xl flex-col gap-5">
      {outOfDate && (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <p>
            {OUT_OF_DATE}
            {refreshError ? ` ${refreshError}` : ''}
          </p>
          <Button size="sm" onClick={first}>
            Retry
          </Button>
        </div>
      )}
      <Card title="To do">
        {steps.length === 0 ? (
          <p>
            {rows.nextCursor === null
              ? 'Nothing to do right now.'
              : 'Nothing to do in what has loaded so far. Load more to see the rest.'}
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {steps.map((step) => {
              const path = safePath(step.startPath);
              // A step that looked in progress may have been handed in since this list was read.
              const unsure = outOfDate && step.stepState === 'in_progress';
              const action = step.stepState === 'in_progress' && !unsure ? 'Continue' : 'Open';
              return (
                <li
                  key={step.applicationStepId}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <div className="min-w-0 wrap-anywhere">
                    <p className="font-medium">{step.title}</p>
                    <p className="text-ink-muted">
                      {kindName[step.kind]} for {step.jobTitle}.{' '}
                      {unsure ? NOT_KNOWN : stepLabel[step.stepState]}
                    </p>
                  </div>
                  {path && step.stepState !== 'locked' && (
                    <ButtonLink href={path} aria-label={`${action} ${step.title}`}>
                      {action}
                    </ButtonLink>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <Card title="Your attempts">
        {attempts.length === 0 ? (
          <p>
            {rows.nextCursor === null
              ? 'You have not started an assessment yet.'
              : 'No attempts in what has loaded so far. Load more to see the rest.'}
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {attempts.map((attempt) => (
              <AttemptRow key={attempt.attemptId} attempt={attempt} />
            ))}
          </ul>
        )}
      </Card>
      {moreError && <p role="alert">{moreError}</p>}
      {refreshError && !outOfDate && <p role="alert">Could not refresh. {refreshError}</p>}
      <ActionRow>
        {rows.nextCursor !== null && (
          <Button aria-disabled={busy || undefined} onClick={more}>
            {moreError ? 'Try loading more again' : 'Load more'}
          </Button>
        )}
        <Button variant="ghost" onClick={first}>
          Refresh
        </Button>
      </ActionRow>
      <TierNotice />
    </div>
  );
}
