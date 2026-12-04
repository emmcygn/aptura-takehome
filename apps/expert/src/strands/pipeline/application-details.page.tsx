import {
  ActionRow,
  Button,
  ButtonLink,
  Card,
  CardSkeleton,
  ConfirmDialog,
  ErrorState,
  formatPay,
  Loading,
  StatusBadge,
  StepProgress,
  TextLink,
} from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useBlocker, useNavigate } from '@tanstack/react-router';
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import {
  applicationKey,
  applicationsKey,
  localTime,
  nextText,
  PAUSED_ACCOUNT_TEXT,
  problemText,
  stepTitle,
  type Application,
  type Job,
} from './application-text';
import { CvUpload } from './cv-upload';
import { DetailsForm, hasUncertain, type SaveState, type Sent, type ShownCv } from './details-form';
import { ListingTerms } from './listing-terms';
import { AccessGate, detailsKey, jobQuery, privateQuery, useAccess } from './access';
import {
  beginSubmit,
  beginWithdraw,
  clearSubmitMarker,
  endWithdraw,
  getSubmitMarker,
  isAlreadyApplied,
  isDefiniteRefusal,
  moveSubmitMarker,
  setSubmitMarker,
  SUBMIT_REFUSALS,
  useAccountSubmitLock,
  useCvAttach,
  useSharedWrites,
  useSubmitPhase,
  useWithdraw,
  WITHDRAW_STALE,
} from './submit-locks';
import { REFRESH_LIMIT_MS, usePolling, useRefreshOnFocus, withLimit } from './use-refresh';

const UNSAVED_NOTE = 'unsaved-before-submit';
const CV_NOTE = 'cv-before-submit';
const WITHDRAW_NOTE = 'withdraw-before-submit';

function Problem({ text }: { text: string | null }) {
  return text === null ? null : (
    <p role="alert" className="font-medium text-danger">
      {text}
    </p>
  );
}

const testLabels: Readonly<Partial<Record<Application['next']['code'], string>>> = {
  take_test: 'Open assessment',
  continue_test: 'Continue assessment',
  retry_test: 'See retry options',
};

/** Says who acts next, with the one thing the expert can do about it. */
function NextStep({
  application,
  refresh,
  poll,
}: {
  application: Application;
  refresh: () => Promise<unknown>;
  poll: () => Promise<unknown>;
}) {
  const scope = usePrivateApi();
  const access = useAccess();
  const navigate = useNavigate();
  const [problem, setProblem] = useState<string | null>(null);
  const { next } = application;
  const waiting = next.code === 'updating' || next.code === 'marking';
  const { stopped, checkAgain } = usePolling(
    waiting,
    () => void poll(),
    () => void refresh(),
  );
  const testLabel = testLabels[next.code];

  async function openTest(stepId: string) {
    setProblem(null);
    access.onStart();
    try {
      const { url } = await scope.rpc.applications.stepLink.query({ applicationStepId: stepId });
      // Never open a link that was given before access was lost.
      if (access.isStale()) return;
      // Stay in this app, whatever host the link was made for.
      await navigate({ to: new URL(url).pathname });
    } catch (error) {
      if (access.readIfLost(error, problemText(error))) return;
      setProblem(problemText(error));
      await refresh();
    }
  }

  return (
    <Card title="What happens next">
      <div className="flex flex-col items-start gap-3">
        <p role="status">{nextText(next, application.quizAvailable)}</p>
        <Problem text={problem} />
        {stopped && <p>This is taking longer than usual.</p>}
        <ActionRow>
          {testLabel !== undefined && application.quizAvailable && next.stepId !== null && (
            <Button
              variant="primary"
              loadingLabel="Opening…"
              onClick={() => (next.stepId === null ? undefined : openTest(next.stepId))}
            >
              {testLabel}
            </Button>
          )}
          {next.code === 'finish_other_test' && (
            <ButtonLink variant="primary" href="/assessments">
              Open My assessments
            </ButtonLink>
          )}
          {next.code === 'view_onboarding' && (
            <ButtonLink variant="primary" href="/onboarding">
              Open Onboarding
            </ButtonLink>
          )}
          {stopped && <Button onClick={checkAgain}>Check again</Button>}
        </ActionRow>
      </div>
    </Card>
  );
}

/** Why a draft can't be submitted now, or null if the job is still open to this expert. */
function blockedText(job: Job | undefined, error: unknown): string | null {
  if (error !== null && describeProblem(error).unavailable) return 'This job is unavailable.';
  switch (job?.apply.mode) {
    case 'closed':
      return 'This job closed before you submitted. You can no longer apply.';
    case 'paused':
      return 'This job is paused. Your draft is saved, and you can submit if it opens again.';
    case 'blocked':
      return 'Your account cannot apply right now. experts@aptura.example is a demo placeholder and is not monitored.';
    default:
      return null;
  }
}

/**
 * Asks before the page is left with changes that are not saved: in the app, and in the
 * browser (close, reload). A forced sign-out goes to the sign-in page and is never held.
 */
function LeaveGuard({ dirty }: { dirty: boolean }) {
  const dirtyNow = useRef(dirty);
  useLayoutEffect(() => {
    dirtyNow.current = dirty;
  });
  const shouldBlockFn = useCallback(
    ({ next }: { next: { pathname: string } }) =>
      dirtyNow.current && next.pathname !== '/sign-in' && next.pathname !== '/sign-up',
    [],
  );
  const enableBeforeUnload = useCallback(() => dirtyNow.current, []);
  const blocker = useBlocker({ shouldBlockFn, enableBeforeUnload, withResolver: true });
  return (
    <ConfirmDialog
      open={blocker.status === 'blocked'}
      onOpenChange={(open) => {
        if (!open) blocker.reset?.();
      }}
      title="Leave this page?"
      description="You have changes that are not saved. If you leave, they will be lost."
      confirmLabel="Leave this page"
      cancelLabel="Stay on this page"
      tone="danger"
      onConfirm={() => blocker.proceed?.()}
    />
  );
}

/** A draft: the terms, the CV, the details, then Submit. */
function Draft({
  application,
  refresh,
  onState,
  onOwnChange,
}: {
  application: Application;
  refresh: () => Promise<unknown>;
  onState: (state: DraftState) => void;
  onOwnChange: () => void;
}) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const accountId = usePrivateAccountId();
  const { id, jobId, next, steps } = application;
  const access = useAccess();
  const job = useQuery(jobQuery(scope, cache, jobId));
  // Submit sends the revision on screen. A refresh in the background must not
  // replace it, so it only changes after the API says the job has changed.
  const [seen, setSeen] = useState<Job | null>(null);
  const [previousPay, setPreviousPay] = useState<{ pay: Job['pay'] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Nothing typed or chosen is kept anywhere but on this page, so leaving asks first.
  const [cvDirty, setCvDirty] = useState(false);
  const [detailsDirty, setDetailsDirty] = useState(false);
  const [formSave, setFormSave] = useState<SaveState>('idle');
  // The form says `idle` when it goes away, and says nothing until its details load. Neither
  // settles an uncertain save, so use the marker too. The form always clears the marker before
  // it says `idle`, so this is up to date whenever the form settles a save.
  const detailsSave: SaveState =
    formSave === 'idle' && hasUncertain(cache, accountId) ? 'unconfirmed' : formSave;
  if (seen === null && job.data !== undefined) setSeen(job.data);
  useRefreshOnFocus(() => void job.refetch());
  // Submit uses what is saved, so it waits until nothing typed or chosen is left unsaved.
  const unsaved = cvDirty || detailsDirty || detailsSave !== 'idle';
  const unsavedNow = useRef(unsaved);
  useLayoutEffect(() => {
    unsavedNow.current = unsaved;
  });
  // A marker for this application's Submit lives in this sign-in's query client (see
  // `submit-locks.ts`). It is set before anything else happens, so a second click, a change that
  // starts before the screen updates, leaving the page and hiding it are all covered, and every
  // form on every page reads it again as each action starts. It is released only when Submit was
  // never sent, got a definite refusal, or a completed read shows this application is no
  // longer a draft. A read that only says `draft` never releases it.
  const phase = useSubmitPhase(cache, accountId, id);
  const sharedWrites = useSharedWrites(cache, accountId);
  // An attach that may still reach the server could change the CV that Submit uses.
  const cvUnsettled = useCvAttach(cache, accountId) !== undefined;
  // A Withdraw that may still run could withdraw this draft first. `Withdraw` says so.
  const withdrawUnsettled = useWithdraw(cache, accountId, id) !== undefined;
  const anyMarker = useAccountSubmitLock(cache, accountId);
  // Submit sends exactly the details and CV shown here, and the server refuses it if either is
  // not what is saved now. The details are the fields themselves. The CV is the one this page
  // just saved or, if there is none, the one from the read that filled the fields. A read in the
  // background changes neither, so a change that the person has not seen is never sent.
  const shownDetails = useRef<Sent | null>(null);
  const onShownChange = useCallback((details: Sent | null) => {
    shownDetails.current = details;
  }, []);
  const [loadedCv, setLoadedCv] = useState<ShownCv | null>(null);
  const [attachedCv, setAttachedCv] = useState<string | null>(null);
  const shownCv = attachedCv ?? loadedCv?.fileId ?? null;
  const [round, setRound] = useState(0);
  /** Drops the details and CV, then loads and shows new ones. Nothing here is unsaved by now. */
  function showAgain() {
    setLoadedCv(null);
    setAttachedCv(null);
    cache.removeQueries({ queryKey: detailsKey, exact: true });
    setRound((current) => current + 1);
  }
  const busy = phase !== undefined;
  useEffect(() => {
    onState({ unsaved, busy });
  }, [unsaved, busy, onState]);
  const [notSent, setNotSent] = useState(false);
  const [checking, setChecking] = useState(false);
  // Timers for reads that must not run for ever. They stop when the page goes away.
  const timers = useRef(new Set<() => void>());
  useEffect(() => {
    const stops = timers.current;
    return () => {
      for (const stop of stops) stop();
      stops.clear();
    };
  }, []);

  /** Waits for a read, but only for as long as the limit allows, or until the page goes away. */
  async function within<T>(read: Promise<T>): Promise<T | null> {
    const { result, cancel } = withLimit(read, REFRESH_LIMIT_MS);
    timers.current.add(cancel);
    const outcome = await result;
    timers.current.delete(cancel);
    return outcome.ok ? outcome.value : null;
  }
  const readWithin = () => within(refresh());

  async function submit(terms: Job) {
    // Checked again as the click is handled, because the screen may not have caught up.
    if (access.isStale() || unsavedNow.current || hasUncertain(cache, accountId)) return;
    const details = shownDetails.current;
    if (details === null || shownCv === null) {
      setNotSent(false);
      setProblem(
        'We could not tell which details and CV are shown, so nothing was sent. We are loading them again. Check both above, then submit.',
      );
      showAgain();
      return;
    }
    // This also checks Withdraw, CVs, saves and earlier Submits, and sets the marker at once.
    const attempt = beginSubmit(cache, accountId, id);
    if (attempt === null) return;
    setProblem(null);
    setNotSent(false);
    access.onStart();
    // `forWrite`'s callback runs just before the request is sent (`trpc.ts`), and nothing else
    // sends it, so this says whether the request ever left.
    let sent = false;
    try {
      await scope
        .forWrite(() => {
          sent = true;
          setSubmitMarker(cache, accountId, id, { phase: 'sent', attempt });
        })
        .applications.submit.mutate({
          applicationId: id,
          revision: terms.revision,
          cvFileId: shownCv,
          details,
        });
      onOwnChange();
    } catch (error) {
      if (!sent) {
        // It never left, so nothing was submitted. Release only this attempt's marker.
        clearSubmitMarker(cache, accountId, id, attempt);
        if (access.readIfLost(error)) return;
        setNotSent(true);
        return;
      }
      if (isAlreadyApplied(error)) {
        // It had already worked, so it settles like a success, below.
      } else if (isDefiniteRefusal(error, SUBMIT_REFUSALS)) {
        clearSubmitMarker(cache, accountId, id, attempt);
        // This clears everything before any read, so it must come before the reads below.
        if (access.readIfLost(error, problemText(error))) return;
        setProblem(problemText(error));
        // Once anything has been refused, nothing from before may read or change the cache.
        if (access.isStale()) return;
        if (describeProblem(error).reason === 'details_changed') {
          // The person must look at the new ones. Nothing here sends Submit again.
          showAgain();
          await readWithin();
          return;
        }
        // If this read does not finish, the old revision stays and the API refuses it again.
        const latest = await within(job.refetch());
        if (describeProblem(error).reason === 'job_changed' && latest?.isSuccess === true) {
          setPreviousPay({ pay: terms.pay });
          setSeen(latest.data);
        }
        await readWithin();
        return;
      } else {
        // It left, and there is no definite answer. It may have been submitted. Only a completed
        // read that shows it is no longer a draft may release the marker.
        moveSubmitMarker(cache, accountId, id, { phase: 'uncertain', attempt });
        // `Details` clears the marker if its new read shows that this is no longer a draft.
        if (access.readIfLost(error)) return;
        const status = await readWithin();
        if (status !== null && status !== 'draft') clearSubmitMarker(cache, accountId, id, attempt);
        return;
      }
    }
    // Submit worked, or it had already worked. Only a completed read that shows the application
    // is no longer a draft may release the locks. Anything else leaves them on. If such a read
    // has already released them, this late answer must not put them back.
    moveSubmitMarker(cache, accountId, id, { phase: 'confirming', attempt });
    const status = await readWithin();
    if (status !== null && status !== 'draft') clearSubmitMarker(cache, accountId, id, attempt);
    else moveSubmitMarker(cache, accountId, id, { phase: 'settling', attempt });
  }

  async function checkAgain() {
    setChecking(true);
    try {
      const status = await readWithin();
      if (status !== null && status !== 'draft') clearSubmitMarker(cache, accountId, id);
    } finally {
      setChecking(false);
    }
  }

  const blocked = phase === undefined ? blockedText(job.data, job.error) : null;
  const submitBlocked =
    unsaved || phase !== undefined || sharedWrites || cvUnsettled || withdrawUnsettled;
  const fromProfile = (kind: 'cv' | 'details') =>
    steps.some((step) => step.kind === kind && step.carriedOver);
  const saved = (kind: 'cv' | 'details') =>
    steps.some((step) => step.kind === kind && step.state === 'passed');
  const changed = () => void refresh();

  return (
    <>
      {seen === null && job.isPending && (
        <Loading label="Loading this job…">
          <CardSkeleton />
        </Loading>
      )}
      {seen === null && job.isError && blocked === null && (
        <ErrorState
          title="Could not load this job"
          message={problemText(job.error)}
          onRetry={() => job.refetch()}
        />
      )}
      {previousPay !== null && seen !== null && (
        <Card title="This job has changed">
          <div className="flex flex-col gap-1">
            <p>Pay before: {formatPay(previousPay.pay)}</p>
            <p>Pay now: {formatPay(seen.pay)}</p>
            <p>Review all the details below. Submit again only if you still want to apply.</p>
          </div>
        </Card>
      )}
      {seen !== null && <ListingTerms job={seen} />}
      <LeaveGuard dirty={unsaved} />
      <Fragment key={round}>
        <Card title="CV">
          <div className="flex min-w-0 flex-col gap-3">
            {saved('cv') && (
              <p>
                {fromProfile('cv')
                  ? 'We will use the CV from your profile. You can upload a new one.'
                  : 'Your CV is saved. You can upload a new one.'}
              </p>
            )}
            {shownCv !== null && (
              <p>
                {attachedCv !== null
                  ? 'Submit will use the CV you just saved.'
                  : typeof loadedCv?.uploadedAt === 'string'
                    ? `Submit will use the CV uploaded on ${localTime(loadedCv.uploadedAt)}.`
                    : 'Submit will use the CV that was saved when your details loaded.'}
              </p>
            )}
            <CvUpload
              onAttached={(fileId) => {
                if (access.isStale()) return;
                setAttachedCv(fileId);
                // The cached details still name the old CV, and the next form would use it.
                void cache.invalidateQueries({ queryKey: detailsKey });
                changed();
              }}
              onDirtyChange={setCvDirty}
              locked={busy}
            />
          </div>
        </Card>
        <Card title="Personal details">
          <div className="flex min-w-0 flex-col gap-3">
            {saved('details') && !detailsDirty && (
              <p>
                {fromProfile('details')
                  ? 'These details came from your profile. Check they are still right.'
                  : 'Your details are saved.'}
              </p>
            )}
            {detailsDirty && <p role="status">You have changes that are not saved yet.</p>}
            <DetailsForm
              onSaved={changed}
              onDirtyChange={setDetailsDirty}
              onSaveStateChange={setFormSave}
              onShownChange={onShownChange}
              onCvLoaded={setLoadedCv}
              locked={busy}
            />
          </div>
        </Card>
      </Fragment>
      {blocked !== null && <p role="status">{blocked}</p>}
      {blocked === null && seen !== null && job.isError && (
        <p role="alert">We could not check for changes to this job. It may be out of date.</p>
      )}
      {blocked === null && job.data?.accountPaused === true && (
        <p role="status">{PAUSED_ACCOUNT_TEXT}</p>
      )}
      <Problem text={problem} />
      {notSent && phase === undefined && (
        <p role="status">Submit was not sent, so nothing was submitted. You can try again.</p>
      )}
      {/* Shown whenever the marker applies, whatever the job, the next step or the forms say. */}
      {phase !== undefined && (
        <div className="flex flex-col items-start gap-2">
          <p id={UNSAVED_NOTE} role="status">
            {phase === 'sending' &&
              'Your application is being sent. Wait for the answer. Nothing here can be changed until then.'}
            {phase === 'sent' &&
              'Your application has been sent, and we are still waiting for the answer. It cannot safely be sent again from here. You can check it while you wait. experts@aptura.example is a demo placeholder and is not monitored.'}
            {phase === 'uncertain' &&
              'Your application may have been submitted. We did not get an answer, and it cannot safely be sent again from here. Check again. experts@aptura.example is a demo placeholder and is not monitored.'}
            {phase === 'confirming' && 'Your application was submitted. Checking the result…'}
            {phase === 'settling' &&
              'Your application was sent, but we could not yet confirm what happened to it. Check again. experts@aptura.example is a demo placeholder and is not monitored.'}
          </p>
          {phase !== 'sending' && phase !== 'confirming' && (
            <Button variant="secondary" onClick={checkAgain} disabled={checking}>
              Check again
            </Button>
          )}
        </div>
      )}
      {anyMarker && phase === undefined && (
        <p role="status">
          Another application is waiting for the answer to its Submit, so your details and CV cannot
          be changed. Open that application and check it. If its status does not change, contact the
          team.
        </p>
      )}
      {blocked === null && seen !== null && next.code === 'submit' && (
        <>
          {cvUnsettled && !sharedWrites && phase === undefined && (
            <p id={CV_NOTE} role="status">
              You cannot submit until we know which CV is saved. Use the CV section above first.
            </p>
          )}
          {unsaved && phase === undefined && (
            <p id={UNSAVED_NOTE} role="status">
              Your changes are not saved, so you cannot submit yet.
              {cvDirty && !cvUnsettled && !sharedWrites && ' Upload your chosen CV, or remove it.'}
              {detailsSave === 'saving' && ' Wait for your details to finish saving.'}
              {sharedWrites &&
                detailsSave !== 'saving' &&
                ' Your details or CV are being saved. Wait for that to finish.'}
              {detailsSave === 'unconfirmed' &&
                ' Save your details again. If they are not shown, load them first with Try again.'}
              {detailsSave === 'idle' &&
                detailsDirty &&
                ' Save your details. If you changed them, you can also change them back to what you last saved.'}
            </p>
          )}
          {sharedWrites && !unsaved && phase === undefined && (
            <p id={UNSAVED_NOTE} role="status">
              You cannot submit yet. Your details or CV are being saved. Wait for that to finish.
            </p>
          )}
          <Button
            variant="primary"
            className="self-start"
            loadingLabel="Submitting…"
            // Not `disabled`: the button stays reachable by keyboard and screen readers, which
            // read the note it points to. Clicking it while blocked sends nothing.
            aria-disabled={submitBlocked ? true : undefined}
            aria-describedby={
              submitBlocked ? `${CV_NOTE} ${UNSAVED_NOTE} ${WITHDRAW_NOTE}` : undefined
            }
            onClick={() => (submitBlocked ? undefined : submit(seen))}
          >
            Submit application
          </Button>
        </>
      )}
    </>
  );
}

class SubmitWaiting extends Error {}
class WithdrawRunning extends Error {}
class WithdrawNotSent extends Error {}
class WithdrawUncertain extends Error {}

function withdrawProblem(error: unknown): string {
  if (error instanceof SubmitWaiting) {
    return 'Your application may have been submitted, so it cannot be withdrawn yet. Check it first.';
  }
  if (error instanceof WithdrawRunning) {
    return 'An earlier withdrawal is still being sent. Wait for its answer.';
  }
  if (error instanceof WithdrawNotSent) {
    return 'This withdrawal was not sent. You can try again if you still want to withdraw.';
  }
  return 'We did not get a clear answer, so your application may still be withdrawn. You cannot submit it. Close this and check its status. experts@aptura.example is a demo placeholder and is not monitored.';
}

/** What a draft tells the page around it. */
type DraftState = { unsaved: boolean; busy: boolean };

function Withdraw({
  application,
  refresh,
  draft,
  onOwnChange,
}: {
  application: Application;
  refresh: () => Promise<Application['status'] | null>;
  draft: DraftState;
  onOwnChange: () => void;
}) {
  const scope = usePrivateApi();
  const access = useAccess();
  const cache = useQueryClient();
  const accountId = usePrivateAccountId();
  const [open, setOpen] = useState(false);
  const stopRead = useRef<(() => void) | null>(null);
  useEffect(() => () => stopRead.current?.(), []);
  // Withdrawing is final. The server only withdraws a draft, and decides the order of Submit
  // and Withdraw under its own lock (`run` and `canWithdraw` in `submission.ts`). So a late
  // Withdraw from any tab cannot undo a Submit. The page cannot tell which one wins, so it also
  // stays blocked while this application's Submit has no settled answer. It says what unsaved
  // work would be lost, and the person still has to confirm.
  const phase = useSubmitPhase(cache, accountId, application.id);
  const waiting = application.status === 'draft' && (draft.busy || phase !== undefined);
  const lost = application.status === 'draft' && draft.unsaved;
  // Once one is sent, only the person can choose to try again, and nothing clears it.
  const withdraw = useWithdraw(cache, accountId, application.id);
  const running = withdraw !== undefined && withdraw.running.length > 0;
  return (
    <>
      <Button
        className="self-start"
        disabled={waiting || running || withdraw?.worked === true}
        aria-describedby={waiting ? 'withdraw-waiting' : undefined}
        onClick={() => setOpen(true)}
      >
        {withdraw === undefined || running || withdraw.worked
          ? 'Withdraw application'
          : 'Try to withdraw again'}
      </Button>
      {withdraw !== undefined && (
        <p id={WITHDRAW_NOTE} role="status">
          {withdraw.worked
            ? 'Your withdrawal worked, so you cannot submit this application. experts@aptura.example is a demo placeholder and is not monitored.'
            : running
              ? 'Your withdrawal is being sent, so this application may still be withdrawn and you cannot submit it. Wait for the answer.'
              : 'This application may still be withdrawn, even if its status has not changed. You cannot submit it. Try to withdraw again only if you still want to. experts@aptura.example is a demo placeholder and is not monitored.'}
        </p>
      )}
      {waiting && (
        <p id="withdraw-waiting" role="status">
          {phase === 'uncertain' || phase === 'settling'
            ? 'You cannot withdraw until we know what happened to Submit. Check the application first. experts@aptura.example is a demo placeholder and is not monitored.'
            : 'You cannot withdraw while your application is being submitted.'}
        </p>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Withdraw your application?"
        description={`This is final. You cannot apply for ${application.jobTitle} again.${
          lost ? ' You have changes that are not saved. They will be lost.' : ''
        }`}
        confirmLabel="Withdraw application"
        // Nobody can promise that it is kept once a withdrawal has started.
        cancelLabel={withdraw === undefined ? 'Keep application' : 'Close'}
        tone="danger"
        getErrorMessage={withdrawProblem}
        onConfirm={async () => {
          const { id } = application;
          // The dialog may have been open when a marker was set, so this checks again. It also
          // records this Withdraw before the first wait, so Submit cannot start after it.
          const attempt = beginWithdraw(cache, accountId, id);
          if (attempt === null) {
            throw getSubmitMarker(cache, accountId, id) === undefined
              ? new WithdrawRunning()
              : new SubmitWaiting();
          }
          access.onStart();
          let sent = false;
          let worked = false;
          let failure: unknown = null;
          try {
            const result = await scope
              .forWrite(() => {
                sent = true;
              })
              .applications.withdraw.mutate({ applicationId: id });
            worked = result.applicationId === id && result.status === 'withdrawn';
          } catch (error) {
            // No error settles a sent Withdraw. It only decides what to clear, read and say.
            failure = error;
          } finally {
            endWithdraw(
              cache,
              accountId,
              id,
              attempt,
              worked ? 'worked' : sent ? 'uncertain' : 'not_sent',
            );
            // Before the read, so the page never says that someone else made this change.
            if (worked) onOwnChange();
          }
          // This clears everything before its own read, and closes this dialog with the page.
          if (failure !== null && access.readIfLost(failure)) return;
          if (isDefiniteRefusal(failure, WITHDRAW_STALE)) {
            // It was not a draft, for example because another tab submitted it first. Show the
            // saved status before saying anything. Only a read that worked can do that.
            const { result, cancel } = withLimit(refresh(), REFRESH_LIMIT_MS);
            stopRead.current = cancel;
            const read = await result;
            stopRead.current = null;
            if (read.ok && read.value !== null && read.value !== 'draft') return;
            throw new WithdrawUncertain();
          }
          void refresh();
          if (!sent) throw new WithdrawNotSent();
          if (!worked) throw new WithdrawUncertain();
        }}
      />
    </>
  );
}

const FINISHED: readonly Application['status'][] = ['staffed', 'declined', 'withdrawn'];
const CLOSED: readonly Application['status'][] = ['declined', 'withdrawn'];

function Details({ id }: { id: string }) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  // If the server says this is gone or not theirs, `access.tsx` closes every page, this one
  // included. Every refresh and poll checks that when it runs, so an older one cannot read.
  const access = useAccess();
  const query = useQuery(
    privateQuery(scope, cache, applicationKey(id), (rpc, signal) =>
      rpc.applications.get.query({ applicationId: id }, { signal }),
    ),
  );
  const accountId = usePrivateAccountId();
  // A completed read that shows this application is no longer a draft settles a Submit that
  // was waiting, and only that releases the locks. An application never goes back to a draft.
  // This runs after every completed read, because a marker can be set after the page already
  // shows the final status, and the next read then shows that same status again.
  const readStatus = query.data?.status;
  const readAt = query.dataUpdatedAt;
  useEffect(() => {
    if (readStatus !== undefined && readStatus !== 'draft') {
      clearSubmitMarker(cache, accountId, id);
    }
  }, [readStatus, readAt, cache, accountId, id]);
  /**
   * Reads the application again. It gives the status only if the read completed after it began.
   * A failed, cancelled or older read gives null, and so can never release anything.
   */
  const refresh = async (): Promise<Application['status'] | null> => {
    if (access.isStale()) return null;
    const startedAt = Date.now();
    void cache.invalidateQueries({ queryKey: applicationsKey });
    const result = await query.refetch();
    if (access.isStale()) return null;
    return result.isSuccess && result.dataUpdatedAt >= startedAt ? result.data.status : null;
  };
  // Polling must not restart a read that has not finished, or a slow read never ends.
  const poll = async () => {
    if (access.isStale()) return null;
    return query.refetch({ cancelRefetch: false });
  };
  useRefreshOnFocus(() => void refresh());
  const [draft, setDraft] = useState<DraftState>({ unsaved: false, busy: false });
  // Set when this page itself submitted or withdrew, so a change it made is not reported as
  // someone else's. Buttons follow the server's own rules: Withdraw shows only when the API says
  // `canWithdraw` for the status just read, which is only for a draft (`submission.ts`).
  const ownChange = useRef(false);
  const markOwnChange = () => {
    ownChange.current = true;
  };
  // A CV attach with no answer yet may have saved the CV that another tab's Submit used.
  const cvUnsettled = useCvAttach(cache, accountId) !== undefined;

  const application = query.data;
  if (application === undefined) {
    if (!query.isError) {
      return (
        <Loading label="Loading your application…">
          <CardSkeleton />
        </Loading>
      );
    }
    return (
      <ErrorState
        title="Could not load your application"
        message={problemText(query.error)}
        onRetry={() => query.refetch()}
      />
    );
  }

  const { status, jobTitle, steps, declineReason, submittedCv } = application;
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <h2 className="min-w-0 font-heading text-[1.875rem] leading-tight tracking-[-0.01em] wrap-anywhere">
          {jobTitle}
        </h2>
        <StatusBadge status={status} audience="expert" />
      </div>
      {query.isError && (
        <p role="alert">We could not check for changes. This may be out of date.</p>
      )}
      {/* The page cannot tell what changed it, so the words do not name a cause. */}
      {status !== 'draft' && draft.unsaved && !ownChange.current && (
        <p role="status">
          {hasUncertain(cache, accountId) || cvUnsettled
            ? 'This application has changed. We cannot tell whether your unsaved changes were used.'
            : 'This application has changed, so your unsaved changes were not used.'}
        </p>
      )}
      <NextStep application={application} refresh={refresh} poll={poll} />
      {declineReason !== null && (
        <Card title="Why we are not going ahead">
          <p className="whitespace-pre-line wrap-anywhere">{declineReason}</p>
        </Card>
      )}
      {(submittedCv === 'missing' || submittedCv === 'no_cv') && !FINISHED.includes(status) && (
        <Card title="We cannot open your CV">
          <p>
            The CV you submitted is missing, and it cannot be replaced here. Contact the team at
            experts@aptura.example (demo placeholder; not monitored).
          </p>
        </Card>
      )}
      <Card title="Your progress">
        <StepProgress
          label="Application steps"
          steps={steps.map((step) => ({
            id: step.id,
            title: stepTitle(step.kind, step.title),
            state: step.state,
            carriedOver: step.carriedOver,
            ...(step.state === 'passed' && (step.kind === 'cv' || step.kind === 'details')
              ? { stateLabel: 'Done' }
              : {}),
          }))}
        />
      </Card>
      {status === 'draft' && (
        <Draft
          application={application}
          refresh={refresh}
          onState={setDraft}
          onOwnChange={markOwnChange}
        />
      )}
      {application.canWithdraw ? (
        <Withdraw
          application={application}
          refresh={refresh}
          draft={draft}
          onOwnChange={markOwnChange}
        />
      ) : (
        status !== 'draft' &&
        !CLOSED.includes(status) && (
          <p>
            Withdrawal support is unavailable in this demo; experts@aptura.example is a demo
            placeholder and is not monitored.
          </p>
        )
      )}
    </>
  );
}

export default function Page({ params }: PageProps) {
  const id = params['applicationId'] ?? '';
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <p>
        <TextLink href="/applications">My applications</TextLink>
      </p>
      {/* A new application gets a new gate, so it starts with its own new read. */}
      <AccessGate
        key={id}
        title="This application is unavailable"
        message="Check the link, open it from My applications, or try again."
      >
        <Details id={id} />
      </AccessGate>
    </div>
  );
}
