import { Button, Card, ErrorState, Field, Form, Input, TextLink } from '@aptura/ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ProblemText } from './auth';
import { PageLoading } from './page-view';
import type { PageProps } from './pages';
import { SessionFenceError, describeProblem } from './problems';
import { safeReturnPath } from './return-path';
import { usePrivateAccountId, usePrivateApi } from './router';
import type { ApiScope } from './trpc';

type Rpc = ApiScope['rpc'];
type Identity = Awaited<ReturnType<Rpc['fakeProviders']['identity']['get']['query']>>;
type Contract = Awaited<ReturnType<Rpc['fakeProviders']['esign']['get']['query']>>;
type View = Identity | Contract;
type Answer = Pick<View, 'status' | 'returnUrl'>;
type Problem = ReturnType<typeof describeProblem>;

const uncertainMessage = "We don't know yet if your answer was saved";
const answerPrefix = 'aptura:expert:fake-answer:';

async function digest(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return new Uint8Array(hash).reduce((key, byte) => key + byte.toString(16).padStart(2, '0'), '');
}

type Provider = 'identity' | 'sign';
type Outcome = keyof typeof results;
type Marker = { owner: string; answerId: string; outcome: Outcome; retried: boolean };

function isOutcome(value: unknown, provider: Provider): value is Outcome {
  return provider === 'identity'
    ? value === 'approved' || value === 'rejected'
    : value === 'signed' || value === 'declined';
}

function parseMarker(raw: string | null, provider: Provider): Marker | undefined {
  if (raw === null) return;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return;
    const { owner, answerId, outcome, retried } = value as Partial<Record<keyof Marker, unknown>>;
    if (
      typeof owner === 'string' &&
      typeof answerId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(answerId) &&
      typeof retried === 'boolean' &&
      isOutcome(outcome, provider)
    ) {
      return { owner, answerId, outcome, retried };
    }
  } catch {
    // Older or damaged markers can be checked, but cannot be replayed safely.
  }
}

function changeMarker(slot: string, change: (raw: string | null) => boolean, signal?: AbortSignal) {
  return navigator.locks.request(slot, { signal }, () => {
    signal?.throwIfAborted();
    return change(localStorage.getItem(slot));
  });
}

function clearMarker(slot: string, matches: (raw: string) => boolean, signal?: AbortSignal) {
  return changeMarker(
    slot,
    (raw) => {
      if (raw === null || !matches(raw)) return false;
      localStorage.removeItem(slot);
      return true;
    },
    signal,
  );
}

const fallback = '/onboarding';

function returnLink(value: unknown) {
  if (typeof value !== 'string') return fallback;
  const path = safeReturnPath(
    value.startsWith(`${location.origin}/`) ? value.slice(location.origin.length) : value,
  );
  return path && /^\/(?:onboarding|applications|projects)(?:[/?#]|$)/.test(path) ? path : fallback;
}

const results = {
  approved: 'Identity check approved.',
  rejected: 'Identity check failed.',
  signed: 'Demo contract signed.',
  declined: 'Demo contract declined.',
};

function isResult(status: Answer['status']): status is keyof typeof results {
  return Object.hasOwn(results, status);
}

/** Parse in inert template content, omit non-visible content, then render as a React text node. */
function contractText(html: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  template.content
    .querySelectorAll('script, style, template, noscript, [hidden]')
    .forEach((element) => element.remove());
  template.content
    .querySelectorAll('br, p, div, li, tr, h1, h2, h3, h4, h5, h6')
    .forEach((element) => element.append('\n'));
  return template.content.textContent?.trim() ?? '';
}

type Retry = { marker: Marker; raw: string };
type State<T> =
  | { phase: 'loading' }
  | { phase: 'reading-result' }
  | { phase: 'uncertain'; problem: Problem }
  | { phase: 'pending'; retry?: Retry; details?: T; problem?: Problem }
  | { phase: 'error'; problem: Problem }
  | { phase: 'open'; view: T; problem?: Problem }
  | { phase: 'finished'; answer: Answer; details?: T; different: boolean };

function validateAnswer(answer: Answer, provider: Provider) {
  if (
    typeof answer?.returnUrl !== 'string' ||
    (answer.status !== (provider === 'identity' ? 'pending' : 'sent') &&
      !isOutcome(answer.status, provider))
  ) {
    throw new Error('Invalid provider response');
  }
}

function sendAnswer(
  rpc: Rpc,
  ref: string,
  marker: Marker,
  signature: string | undefined,
  signal: AbortSignal,
) {
  const { answerId, outcome } = marker;
  switch (outcome) {
    case 'approved':
    case 'rejected':
      return rpc.fakeProviders.identity.resolve.mutate({ ref, answerId, outcome }, { signal });
    case 'declined':
      return rpc.fakeProviders.esign.decline.mutate({ ref, answerId }, { signal });
    case 'signed':
      if (!signature) throw new Error('Original signature is unavailable');
      return rpc.fakeProviders.esign.sign.mutate({ ref, answerId, signature }, { signal });
  }
}

function useFakePage<T extends View>(
  provider: Provider,
  ref: string,
  read: (signal: AbortSignal) => Promise<T>,
  readStatus: (signal: AbortSignal) => Promise<Answer>,
) {
  const [state, setState] = useState<State<T>>({ phase: 'loading' });
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const active = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const storageKey = useRef<string | undefined>(undefined);
  const ownerKey = useRef<string | undefined>(undefined);
  const details = useRef<T | undefined>(undefined);
  const submitted = useRef<Outcome | undefined>(undefined);
  const unusedReservation = useRef<string | undefined>(undefined);

  const releaseReservation = useCallback(async (slot: string, signal: AbortSignal) => {
    const raw = unusedReservation.current;
    if (raw === undefined) return false;
    const removed = await clearMarker(slot, (value) => value === raw, signal);
    unusedReservation.current = undefined;
    if (removed) submitted.current = undefined;
    return removed;
  }, []);

  const finish = useCallback((answer: Answer, attempted?: Outcome) => {
    setState({
      phase: 'finished',
      answer,
      details: details.current,
      different: attempted !== undefined && attempted !== answer.status,
    });
  }, []);

  const check = useCallback(
    async (keepOpen = false, problem?: Problem) => {
      active.current?.abort();
      const operation = new AbortController();
      const { signal } = operation;
      active.current = operation;
      setRefreshing(true);
      let uncertain = unusedReservation.current !== undefined;
      try {
        const [slot, owner] = await Promise.all([
          digest(`${provider}:${ref}`).then((key) => answerPrefix + key),
          digest(JSON.stringify([provider, ref, accountId])),
        ]);
        signal.throwIfAborted();
        storageKey.current = slot;
        ownerKey.current = owner;
        if (unusedReservation.current !== undefined) await releaseReservation(slot, signal);
        signal.throwIfAborted();
        let raw = localStorage.getItem(slot);
        uncertain = raw !== null;
        setState((current) =>
          current.phase === 'finished' ||
          (keepOpen && (current.phase === 'open' || current.phase === 'pending'))
            ? current
            : uncertain
              ? { phase: 'reading-result' }
              : { phase: 'loading' },
        );
        let statusOnly = uncertain || keepOpen;
        while (true) {
          const view = statusOnly ? undefined : await read(signal);
          const answer = view ?? (await readStatus(signal));
          signal.throwIfAborted();
          validateAnswer(answer, provider);
          if (view) details.current = view;
          const marker = parseMarker(raw, provider);
          const ownMarker = marker?.owner === owner ? marker : undefined;
          if (isResult(answer.status)) {
            if (raw !== null || localStorage.getItem(slot) !== null) {
              await clearMarker(
                slot,
                (value) => {
                  const current = parseMarker(value, provider);
                  return !current || current.owner === owner;
                },
                signal,
              ).catch(() => undefined);
            }
            if (provider === 'sign' && !details.current) {
              try {
                const contract = await read(signal);
                signal.throwIfAborted();
                validateAnswer(contract, provider);
                details.current = contract;
              } catch (error) {
                if (describeProblem(error, 'fake').unavailable) throw error;
              }
            }
            signal.throwIfAborted();
            finish(answer, submitted.current ?? ownMarker?.outcome);
            return;
          }
          const current = localStorage.getItem(slot);
          uncertain = current !== null;
          if (current !== raw) {
            // A pending read can predate a write whose tab has already cleared the marker.
            raw = current;
            statusOnly = true;
            continue;
          }
          if (raw !== null) {
            if (ownMarker?.outcome === 'signed' && !details.current) {
              statusOnly = false;
              continue;
            }
            setState({
              phase: 'pending',
              retry: ownMarker ? { marker: ownMarker, raw } : undefined,
              details: details.current,
              problem,
            });
            return;
          }
          // If this tab has not loaded the page details yet, fetch them before offering answers.
          if (!details.current) {
            statusOnly = false;
            continue;
          }
          setState({ phase: 'open', view: details.current, problem });
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        const problem = describeProblem(error, 'fake');
        if (problem.unavailable) details.current = undefined;
        setState(
          uncertain && !problem.unavailable
            ? { phase: 'uncertain', problem }
            : { phase: 'error', problem },
        );
      } finally {
        if (active.current === operation) {
          active.current = null;
          setRefreshing(false);
        }
      }
    },
    [accountId, finish, provider, read, readStatus, ref, releaseReservation],
  );

  useEffect(() => {
    if (!locked.current) void check();
    const onStorage = (event: StorageEvent) => {
      if (!locked.current && (event.key === null || event.key === storageKey.current)) {
        void check(true);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      // A session cover preserves this page instance. In-flight replies still use the session fence.
      if (!locked.current) active.current?.abort();
    };
  }, [check]);

  async function answer(outcome: Outcome, signature?: string) {
    if (locked.current || active.current) return;
    const retry = state.phase === 'pending' ? state.retry : undefined;
    if (state.phase !== 'open' && !retry) return;
    if (retry && retry.marker.outcome !== outcome) return;
    const slot = storageKey.current;
    const owner = ownerKey.current;
    if (!slot || !owner || !navigator.locks) {
      setState({ phase: 'error', problem: describeProblem(new SessionFenceError('unavailable')) });
      return;
    }
    const marker = retry
      ? { ...retry.marker, retried: true }
      : {
          owner,
          answerId: crypto.randomUUID(),
          outcome,
          retried: false,
        };
    if (outcome === 'signed' && !signature) return;
    locked.current = true;
    setSaving(true);
    submitted.current = outcome;
    const operation = new AbortController();
    const { signal } = operation;
    active.current = operation;
    const raw = JSON.stringify(marker);
    let dispatched = false;
    try {
      const claimed = await changeMarker(
        slot,
        (current) => {
          if (current !== (retry?.raw ?? null)) return false;
          if (current === raw) return true;
          // Record the candidate before writing, since storage can fail after saving it.
          if (!retry) unusedReservation.current = raw;
          localStorage.setItem(slot, raw);
          if (localStorage.getItem(slot) !== raw) throw new SessionFenceError('unavailable');
          return true;
        },
        signal,
      );
      if (!claimed) {
        await check(true);
        return;
      }
      const saved = await sendAnswer(
        scope.forWrite(() => {
          dispatched = true;
          unusedReservation.current = undefined;
        }),
        ref,
        marker,
        signature,
        signal,
      );
      signal.throwIfAborted();
      validateAnswer(saved, provider);
      if (!isResult(saved.status)) {
        await check();
        return;
      }
      await clearMarker(
        slot,
        (value) => parseMarker(value, provider)?.owner === owner,
        signal,
      ).catch(() => undefined);
      signal.throwIfAborted();
      finish(saved, outcome);
    } catch (error) {
      if (signal.aborted) return;
      const problem = describeProblem(error, 'fake');
      const refused =
        problem.reason === 'signature_mismatch' ||
        problem.reason === 'not_found' ||
        problem.reason === 'expired';
      if (!retry && dispatched && refused) {
        // Only the first request is known to have been refused. A retry would change the raw marker.
        unusedReservation.current = raw;
      }
      if (unusedReservation.current !== undefined) {
        let removed: boolean;
        try {
          removed = await releaseReservation(slot, signal);
        } catch {
          if (!signal.aborted) setState({ phase: 'uncertain', problem });
          return;
        }
        if (signal.aborted) return;
        if (removed && state.phase === 'open') {
          if (problem.unavailable) details.current = undefined;
          setState(problem.unavailable ? { phase: 'error', problem } : { ...state, problem });
          return;
        }
      }
      await check(true, problem.uncertain || problem.unavailable ? undefined : problem);
    } finally {
      if (active.current === operation) active.current = null;
      locked.current = false;
      setSaving(false);
    }
  }

  return { state, saving, refreshing, answer, check };
}

function validRef(ref: unknown): ref is string {
  return typeof ref === 'string' && ref.length > 0 && ref.length <= 100;
}

const choices: Record<Outcome, string> = {
  approved: 'Approve identity check',
  rejected: 'Fail identity check',
  signed: 'Sign demo contract',
  declined: 'Decline demo contract',
};

function Status({
  state,
  check,
  answer,
  busy,
}: {
  state: Exclude<State<View>, { phase: 'open' }>;
  check: () => Promise<void>;
  answer: (outcome: Outcome) => Promise<void>;
  busy: boolean;
}) {
  if (state.phase === 'loading') return <PageLoading title="demo details" />;
  if (state.phase === 'reading-result') {
    return (
      <>
        <p>{uncertainMessage}</p>
        <PageLoading title="the saved result" />
      </>
    );
  }
  if (state.phase === 'pending' || state.phase === 'uncertain') {
    return (
      <Card>
        <p role="status">
          {state.phase === 'pending' ? 'No answer was saved when we checked.' : uncertainMessage}
        </p>
        <p>
          {state.phase === 'pending' && 'You can’t change your choice. '}
          The earlier request may still finish. The first saved answer counts.
        </p>
        {state.problem &&
          (state.phase === 'uncertain' || state.retry?.marker.outcome !== 'signed') && (
            <ProblemText problem={state.problem} />
          )}
        <div className="flex flex-wrap gap-3">
          {state.phase === 'pending' && state.retry && state.retry.marker.outcome !== 'signed' && (
            <>
              <p id="pending-answer" className="w-full">
                Answer to retry: {choices[state.retry.marker.outcome]}
              </p>
              <Button
                aria-describedby="pending-answer"
                aria-disabled={busy}
                onClick={() => {
                  if (state.retry) return answer(state.retry.marker.outcome);
                }}
              >
                Try again
              </Button>
            </>
          )}
          <Button
            aria-disabled={busy}
            onClick={() => {
              if (!busy) return check();
            }}
          >
            Check status again
          </Button>
        </div>
        <BackLink href={fallback} />
      </Card>
    );
  }
  if (state.phase === 'finished' && isResult(state.answer.status)) {
    return (
      <Card>
        <div role="status">
          {state.different && <p>A different answer was already saved.</p>}
          <p>{results[state.answer.status]}</p>
        </div>
        <BackLink href={returnLink(state.answer.returnUrl)} />
      </Card>
    );
  }
  if (state.phase !== 'error') return null;
  const { problem } = state;
  return (
    <>
      <ErrorState
        message={
          <>
            <span>{problem.message}</span>
            {problem.requestId && (
              <>
                <br />
                Request ID: {problem.requestId}
              </>
            )}
          </>
        }
        onRetry={problem.unavailable ? undefined : check}
      />
      <BackLink href={fallback} />
    </>
  );
}

function BackLink({ href }: { href: string }) {
  const label = href.startsWith('/onboarding')
    ? 'Back to onboarding'
    : href.startsWith('/projects')
      ? 'Back to projects'
      : 'Back to my applications';
  return <TextLink href={href}>{label}</TextLink>;
}

function Unavailable() {
  return (
    <>
      <ErrorState message="This link is unavailable or has expired." />
      <BackLink href={fallback} />
    </>
  );
}

export function FakeIdentity({ params }: PageProps) {
  const { ref } = params;
  return (
    <>
      <p>This is a demo simulation. You do not need to provide identity documents.</p>
      {validRef(ref) ? <IdentityPage providerRef={ref} /> : <Unavailable />}
    </>
  );
}

function IdentityPage({ providerRef: ref }: { providerRef: string }) {
  const scope = usePrivateApi();
  const { rpc } = scope;
  const read = useCallback(
    (signal: AbortSignal) => rpc.fakeProviders.identity.status.query({ ref }, { signal }),
    [rpc, ref],
  );
  const get = useCallback(
    (signal: AbortSignal) => rpc.fakeProviders.identity.get.query({ ref }, { signal }),
    [rpc, ref],
  );
  const { state, saving, refreshing, answer, check } = useFakePage('identity', ref, get, read);
  if (state.phase !== 'open')
    return <Status state={state} check={check} answer={answer} busy={saving || refreshing} />;
  return (
    <Card>
      <div className="flex flex-wrap gap-3">
        <Button
          variant="primary"
          aria-disabled={saving || refreshing}
          onClick={() => answer('approved')}
        >
          {choices.approved}
        </Button>
        <Button aria-disabled={saving || refreshing} onClick={() => answer('rejected')}>
          {choices.rejected}
        </Button>
      </div>
      {saving && <p role="status">Saving your answer…</p>}
      {state.problem && <ProblemText problem={state.problem} />}
      <BackLink href={returnLink(state.view.returnUrl)} />
    </Card>
  );
}

export function FakeSign({ params }: PageProps) {
  const { ref } = params;
  return (
    <>
      <p>This is a demo simulation. Your answer only applies to this demo contract.</p>
      {validRef(ref) ? <SignPage providerRef={ref} /> : <Unavailable />}
    </>
  );
}

function SignPage({ providerRef: ref }: { providerRef: string }) {
  const scope = usePrivateApi();
  const { rpc } = scope;
  const read = useCallback(
    async (signal: AbortSignal) => {
      const view = await rpc.fakeProviders.esign.get.query({ ref }, { signal });
      if (typeof view?.html !== 'string' || typeof view.signerName !== 'string')
        throw new Error('Invalid contract response');
      return view;
    },
    [rpc, ref],
  );
  const readStatus = useCallback(
    (signal: AbortSignal) => rpc.fakeProviders.esign.status.query({ ref }, { signal }),
    [rpc, ref],
  );
  const { state, saving, refreshing, answer, check } = useFakePage('sign', ref, read, readStatus);
  const [signatureDraft, setSignatureDraft] = useState('');
  const [invalidSignature, setInvalidSignature] = useState<string>();
  const clearDraft =
    state.phase === 'finished' || (state.phase === 'error' && state.problem.unavailable);
  useEffect(() => {
    if (clearDraft) {
      setSignatureDraft('');
      setInvalidSignature(undefined);
    }
  }, [clearDraft]);
  const signingAgain = state.phase === 'pending' && state.retry?.marker.outcome === 'signed';
  if (state.phase !== 'open' && !signingAgain) {
    return (
      <>
        <Status state={state} check={check} answer={answer} busy={saving || refreshing} />
        {state.phase === 'finished' && state.details && (
          <ContractDetails html={state.details.html} />
        )}
        {signatureDraft &&
          (state.phase === 'reading-result' ||
            state.phase === 'uncertain' ||
            state.phase === 'pending') && (
            <Field label="Name you entered">
              <Input value={signatureDraft} readOnly />
            </Field>
          )}
      </>
    );
  }
  const view = state.phase === 'open' ? state.view : state.details;
  const { problem } = state;
  const busy = saving || refreshing;

  return (
    <>
      {view && <ContractDetails html={view.html} />}
      <Card>
        <Form
          onSubmit={(data) => {
            if (busy) return;
            const signature = String(data.get('signature') ?? '').trim();
            if (
              !signature ||
              signature.length > 200 ||
              (state.phase === 'open' &&
                signature.toLowerCase() !== state.view.signerName.trim().toLowerCase())
            ) {
              setInvalidSignature('Type your name as it is shown (up to 200 characters).');
              return;
            }
            setInvalidSignature(undefined);
            return answer('signed', signature);
          }}
        >
          <Field
            label="Your name"
            hint={
              state.phase === 'open'
                ? `Type your name as shown: ${state.view.signerName}`
                : 'Type your name to sign again.'
            }
            required
            error={
              invalidSignature ??
              (problem?.reason === 'signature_mismatch' ? problem.message : undefined)
            }
          >
            <Input
              name="signature"
              autoComplete="off"
              value={signatureDraft}
              onChange={(event) => setSignatureDraft(event.currentTarget.value)}
            />
          </Field>
          <div className="flex flex-wrap gap-3">
            <Button type="submit" variant="primary" aria-disabled={busy}>
              Sign demo contract
            </Button>
            {state.phase === 'open' && (
              <Button aria-disabled={busy} onClick={() => answer('declined')}>
                Decline demo contract
              </Button>
            )}
          </div>
          {saving && <p role="status">Saving your answer…</p>}
          {problem && <ProblemText problem={problem} />}
        </Form>
        {state.phase === 'open' && <BackLink href={returnLink(state.view.returnUrl)} />}
      </Card>
      {state.phase === 'pending' && (
        <Status state={state} check={check} answer={answer} busy={busy} />
      )}
    </>
  );
}

function ContractDetails({ html }: { html: string }) {
  return (
    <Card title="Contract details">
      <p className="whitespace-pre-wrap wrap-anywhere">{contractText(html)}</p>
    </Card>
  );
}
