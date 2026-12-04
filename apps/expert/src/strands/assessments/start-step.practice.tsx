import { ActionRow, Button, Card, CONTACT_LABEL } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { usePrivateApi } from '../../router';

type AssessmentApi = ReturnType<typeof usePrivateApi>['rpc']['assessments'];
type Target = Parameters<AssessmentApi['startPage']['query']>[0];
type Page = Awaited<ReturnType<AssessmentApi['startPage']['query']>>;
type Attempt = NonNullable<Page['attempt']>;
type Status = Page['status'];

const blockers = {
  not_found: 'Open the practice quiz from your application.',
  account_blocked: 'Your account cannot start a practice quiz right now.',
  application_closed: 'This application is no longer accepting this step.',
  step_locked: 'Finish the earlier steps in your application first.',
  step_done: 'This step is already complete.',
  result_pending: 'A result is pending. Check back before trying again.',
  project_not_active: 'This project is not currently accepting practice attempts.',
  consent_required:
    'Project practice is unavailable. Exact project consent cannot be verified here yet.',
  requirement_changed: 'This requirement has changed. Open the latest link from your application.',
  assessment_not_published: 'A practice quiz is unavailable for this step.',
  already_passed: 'You already have a valid pass for this step.',
  result_updating: 'Your result is saved. Your application is still updating.',
} satisfies Record<Extract<Status, { status: 'blocked' }>['reason'], string>;

function statusText(status: Status) {
  switch (status.status) {
    case 'blocked':
      return blockers[status.reason];
    case 'resume':
      return 'Check the status of your saved practice attempt.';
    case 'cooldown':
      return `You can try again after ${new Date(status.retryAt).toLocaleString()}.`;
    case 'ops_required':
      return status.reason === 'no_attempts_left'
        ? `You have used all your attempts. Contact the team at ${CONTACT_LABEL} if you need another try.`
        : `Your access to this attempt has ended. Contact the team at ${CONTACT_LABEL} for help.`;
    case 'other_attempt_open':
      return 'Finish your other open attempt before starting this one.';
    case 'ready':
      return null;
  }
}

function outcomeText(attempt: Attempt) {
  if (attempt.state === 'passed') return 'You passed the practice quiz.';
  if (attempt.state === 'failed') return 'You did not pass the practice quiz.';
  if (attempt.state === 'waiting') return 'Your answers were submitted. A result is pending.';
  if (attempt.state === 'access_ended') return 'Your saved answers are still available to read.';
  if (attempt.state === 'voided') return 'This attempt was voided.';
  if (attempt.endReason === 'time_limit')
    return 'Time expired and the attempt ended without a result.';
  return 'The attempt ended without a result.';
}

export const validPracticeId = (id: string | undefined): id is string =>
  id !== undefined && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export function PracticeStart({ target }: { target: Target }) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const key = ['assessment-start', target] as const;
  const page = useQuery(
    scope.query(key, (rpc, signal) => rpc.assessments.startPage.query(target, { signal })),
  );
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const updateAttempt = (attempt: Omit<Attempt, 'questions'>) => {
    void cache.cancelQueries({ queryKey: key, exact: true });
    cache.setQueryData<Page>(key, (previous) =>
      previous?.attempt?.id === attempt.id
        ? { ...previous, attempt: { ...attempt, questions: previous.attempt.questions } }
        : previous,
    );
    if (attempt.state !== 'open') void page.refetch();
  };
  async function start() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setStarting(true);
    setStartError(false);
    try {
      await cache.cancelQueries({ queryKey: key, exact: true });
      controller.signal.throwIfAborted();
      const rpc = scope.forWrite(() => {});
      const saved = await rpc.assessments.start.mutate(target, { signal: controller.signal });
      if (!controller.signal.aborted) cache.setQueryData(key, saved);
    } catch {
      if (!controller.signal.aborted) {
        setStartError(true);
        void page.refetch();
      }
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setStarting(false);
    }
  }

  const details = page.data;
  const result = details?.attempt;
  const reason = details === undefined ? null : statusText(details.status);
  const duration = details?.timeLimitSeconds;
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <Card>
        <h2 className="font-heading text-[1.625rem] leading-tight tracking-[-0.01em]">
          Practice quiz
        </h2>
        <p className="mt-2">
          Choose an answer for each question. Save your answers before you hand them in. When time
          runs out, only saved answers count.
        </p>
        {duration != null && (
          <p className="mt-2">
            Time limit {duration % 60 === 0 ? `${duration / 60} minutes` : `${duration} seconds`}.
          </p>
        )}
        {details?.remaining != null && (
          <p>
            {details.remaining} {details.remaining === 1 ? 'attempt' : 'attempts'} left.
          </p>
        )}
        {duration != null && details?.remaining === null && <p>Unlimited attempts.</p>}
        {page.isPending && <p role="status">Checking availability…</p>}
        {page.isError && (
          <p role="alert">
            {target.kind === 'project_requirement'
              ? blockers.consent_required
              : 'Could not load the practice quiz.'}
          </p>
        )}
        {startError && result?.state !== 'open' && (
          <p role="alert">Could not confirm the start. Check the saved status or try again.</p>
        )}
        {result?.state !== 'open' && reason && <p className="mt-2">{reason}</p>}
        {details?.otherAttemptUrl && (
          <a className="mt-2 underline" href={details.otherAttemptUrl}>
            Open saved attempt
          </a>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          {details?.status.status === 'ready' && result?.state !== 'open' && (
            <Button
              type="button"
              variant="primary"
              disabled={starting}
              onClick={() => void start()}
            >
              {starting ? 'Starting…' : 'Start practice quiz'}
            </Button>
          )}
          {(page.isError ||
            startError ||
            (details?.status.status === 'blocked' &&
              (details.status.reason === 'result_updating' ||
                details.status.reason === 'result_pending')) ||
            (details?.status.status === 'resume' && result?.state !== 'open')) && (
            <Button type="button" disabled={page.isFetching} onClick={() => void page.refetch()}>
              Check status
            </Button>
          )}
        </div>
      </Card>
      {result?.state === 'open' && (
        <Quiz key={result.id} attempt={result} save={updateAttempt} reload={page.refetch} />
      )}
      {result && result.state !== 'open' && (
        <Card>
          <p role="status">{outcomeText(result)}</p>
          {Object.keys(result.answers).length > 0 && (
            <details className="mt-2">
              <summary>Review your saved answers</summary>
              <dl className="mt-2">
                {result.questions.map((question) => {
                  const answer = question.options[result.answers[question.id] ?? -1];
                  return answer === undefined ? null : (
                    <div key={question.id} className="mt-2 break-words">
                      <dt className="font-medium">{question.prompt}</dt>
                      <dd>{answer}</dd>
                    </div>
                  );
                })}
              </dl>
            </details>
          )}
        </Card>
      )}
    </div>
  );
}

function Quiz({
  attempt,
  save,
  reload,
}: {
  attempt: Attempt;
  save: (attempt: Omit<Attempt, 'questions'>) => void;
  reload: () => Promise<{ isError: boolean; data?: Page }>;
}) {
  const scope = usePrivateApi();
  const groupId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [draft, setDraft] = useState(attempt.answers);
  const [revision, setRevision] = useState(attempt.revision);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [remaining, setRemaining] = useState<number | null>(null);
  const pending = useRef<AbortController | null>(null);
  const checkedCutoff = useRef<string | null>(null);
  const due = attempt.dueAt;
  const cutoff = attempt.cutoffAt;
  const serverTime = attempt.serverTime;
  useEffect(() => {
    heading.current?.focus();
    return () => pending.current?.abort();
  }, []);
  useEffect(() => {
    if (due === null || cutoff === null) return;
    const origin = performance.now();
    const allowed = Date.parse(due) - Date.parse(serverTime);
    const closeIn = Math.max(0, Date.parse(cutoff) - Date.parse(serverTime));
    const tick = () =>
      setRemaining(Math.max(0, Math.ceil((allowed - (performance.now() - origin)) / 1000)));
    tick();
    const timer = window.setInterval(tick, 500);
    const status =
      checkedCutoff.current === cutoff
        ? undefined
        : window.setTimeout(() => {
            checkedCutoff.current = cutoff;
            void reload();
          }, closeIn);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(status);
    };
  }, [due, cutoff, serverTime, reload]);

  const dirty =
    Object.keys(draft).length !== Object.keys(attempt.answers).length ||
    Object.entries(draft).some(([key, answer]) => attempt.answers[key] !== answer);
  const conflict = revision !== attempt.revision;
  const ended = remaining === 0;
  const cutoffPassed = cutoff !== null && Date.parse(serverTime) >= Date.parse(cutoff);

  async function command(kind: 'save' | 'submit') {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const rpc = scope.forWrite(() => {});
      const input = { attemptId: attempt.id, revision };
      const reply =
        kind === 'save'
          ? await rpc.assessments.saveAnswers.mutate(
              { ...input, answers: draft },
              { signal: controller.signal },
            )
          : await rpc.assessments.submit.mutate(input, { signal: controller.signal });
      controller.signal.throwIfAborted();
      if (reply.outcome === 'conflict') {
        setError(
          'Your saved answers changed in another window. Load the saved answers before continuing.',
        );
      } else {
        setRevision(reply.attempt.revision);
        if (reply.outcome === 'saved') setMessage('Answers saved.');
      }
      save(reply.attempt);
    } catch {
      if (!controller.signal.aborted) {
        if (kind === 'submit') setUncertain(true);
        setError(
          kind === 'save'
            ? 'Could not confirm your save. Try again before handing in.'
            : 'Could not confirm your hand-in. Check the saved status.',
        );
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function checkStatus() {
    if (pending.current || busy) return;
    setBusy(true);
    try {
      const reply = await reload();
      if (reply.isError) {
        setError('Could not check your saved status. Try again.');
      } else {
        setUncertain(false);
        setError('');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <h2
        ref={heading}
        tabIndex={-1}
        className="font-heading text-[1.625rem] leading-tight tracking-[-0.01em]"
      >
        Your practice attempt
      </h2>
      {remaining !== null && (
        <p role="timer" className="mt-2">
          {ended
            ? 'Time limit reached. Check the saved status.'
            : `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} remaining`}
        </p>
      )}
      <div className="mt-4 flex min-w-0 flex-col gap-5">
        {attempt.questions.map((question) => (
          <fieldset
            key={question.id}
            disabled={busy || ended || conflict || uncertain}
            className="min-w-0"
          >
            <legend className="break-words font-medium">{question.prompt}</legend>
            {question.options.map((option, index) => (
              <label key={index} className="my-1 flex min-h-10 items-center gap-2 break-words">
                <input
                  type="radio"
                  name={`${groupId}-${question.id}`}
                  checked={draft[question.id] === index}
                  onChange={() => {
                    setDraft({ ...draft, [question.id]: index });
                    setMessage('');
                  }}
                />
                <span className="min-w-0">{option}</span>
              </label>
            ))}
          </fieldset>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      <ActionRow className="mt-3">
        <Button
          type="button"
          disabled={busy || !dirty || ended || conflict || uncertain}
          onClick={() => void command('save')}
        >
          Save answers
        </Button>
        <Button
          type="button"
          variant="primary"
          disabled={busy || uncertain || (!cutoffPassed && (dirty || ended || conflict))}
          onClick={() => void command('submit')}
        >
          {cutoffPassed ? 'Finish timed-out attempt' : 'Hand in'}
        </Button>
        {(ended || uncertain) && (
          <Button type="button" disabled={busy} onClick={() => void checkStatus()}>
            Check status
          </Button>
        )}
        {conflict && (
          <Button
            type="button"
            onClick={() => {
              setDraft(attempt.answers);
              setRevision(attempt.revision);
              setError('');
            }}
          >
            Load saved answers
          </Button>
        )}
      </ActionRow>
    </Card>
  );
}
