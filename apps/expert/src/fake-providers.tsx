import {
  ActionRow,
  Button,
  Card,
  ConfirmDialog,
  ErrorState,
  Field,
  Form,
  Input,
  TextLink,
} from '@aptura/ui';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { ProblemText } from './auth';
import { PageLoading } from './page-view';
import type { PageProps } from './pages';
import { SessionFenceError, describeProblem } from './problems';
import { ProviderNotice } from './provider-modes';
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
const answerTimeout = 15_000;
const statusCheckTimeout = 10_000;
const markerCleanupRetryDelay = 10_000;

class ProviderTimeout extends Error {}

async function withinDeadline<T>(
  lifetime: AbortSignal,
  limit: number,
  run: (signal: AbortSignal) => Promise<T>,
) {
  lifetime.throwIfAborted();
  const operation = new AbortController();
  const { signal } = operation;
  const cancel = () => operation.abort(lifetime.reason);
  lifetime.addEventListener('abort', cancel, { once: true });
  const timeout = window.setTimeout(() => operation.abort(new ProviderTimeout()), limit);
  try {
    const stopped = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return await Promise.race([stopped, run(signal)]);
  } finally {
    window.clearTimeout(timeout);
    lifetime.removeEventListener('abort', cancel);
  }
}

function providerProblem(error: unknown) {
  const problem = describeProblem(error, 'fake');
  return error instanceof ProviderTimeout
    ? { ...problem, message: 'The request took too long. Please try again.' }
    : problem;
}

function storageProblem(outcome: Outcome) {
  return {
    ...describeProblem(new SessionFenceError('unavailable'), 'fake'),
    message: `We could not save “${choices[outcome]}” in this browser. Free up site storage and try again.`,
  };
}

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

function changeMarker<T>(
  slot: string,
  change: (raw: string | null) => T | Promise<T>,
  signal?: AbortSignal,
) {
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
  approved: 'Identity check approved (demo).',
  rejected: 'Identity check failed (demo).',
  signed: 'Demo contract signed (demo only, not a real agreement).',
  declined: 'Demo contract declined (demo). To reopen it, contact us.',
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

/**
 * Whether the server accepts the text, and the page shows a letter or number.
 * U+13441 and U+13442 are blank hieroglyphs. The server checks again when signing.
 */
function hasTextToSign({ html, canSign }: Pick<Contract, 'html' | 'canSign'>) {
  return (
    canSign !== false &&
    /(?![\p{Default_Ignorable_Code_Point}\u{13441}\u{13442}])[\p{L}\p{N}]/u.test(contractText(html))
  );
}

const missingText = 'It has no text, or we can’t show all of it safely. Contact the Aptura team.';

type Retry = { marker: Marker; raw: string };
type State<T> =
  | { phase: 'loading' }
  | { phase: 'reading-result' }
  | { phase: 'recovery'; pending: boolean; retry?: Retry; details?: T; problem?: Problem }
  | { phase: 'error'; problem: Problem }
  | { phase: 'open'; view: T; problem?: Problem }
  | {
      phase: 'finished';
      answer: Answer;
      details?: T;
      detailsUnavailable?: boolean;
      different: boolean;
      moveFocus: boolean;
    };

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
  const confirmed = useRef<Answer | undefined>(undefined);
  const statusButton = useRef<HTMLButtonElement>(null);
  const submitted = useRef<Outcome | undefined>(undefined);
  const unusedReservation = useRef<string | undefined>(undefined);
  const reservationProblem = useRef<Problem | undefined>(undefined);

  const releaseReservation = useCallback(async (slot: string, signal: AbortSignal) => {
    const raw = unusedReservation.current;
    if (raw === undefined) return false;
    const removed = await clearMarker(slot, (value) => value === raw, signal);
    signal.throwIfAborted();
    unusedReservation.current = undefined;
    if (removed) submitted.current = undefined;
    return removed;
  }, []);

  const finish = useCallback((answer: Answer, attempted?: Outcome, detailsUnavailable = false) => {
    if (confirmed.current) return;
    confirmed.current = answer;
    setState({
      phase: 'finished',
      answer,
      details: details.current,
      detailsUnavailable,
      different: attempted !== undefined && attempted !== answer.status,
      moveFocus: statusButton.current === document.activeElement,
    });
  }, []);

  const savedAnswer = state.phase === 'finished' ? state.answer : undefined;
  useEffect(() => {
    const slot = storageKey.current;
    const owner = ownerKey.current;
    if (!savedAnswer || !slot || !owner) return;
    const operation = new AbortController();
    let retryTimer: number | undefined;

    async function cleanMarker(slot: string, owner: string) {
      try {
        await withinDeadline(operation.signal, statusCheckTimeout, (signal) =>
          clearMarker(
            slot,
            (value) => {
              const marker = parseMarker(value, provider);
              return !marker || marker.owner === owner;
            },
            signal,
          ),
        );
      } catch {
        if (!operation.signal.aborted) {
          retryTimer = window.setTimeout(
            () => void cleanMarker(slot, owner),
            markerCleanupRetryDelay,
          );
        }
      }
    }

    void cleanMarker(slot, owner);
    return () => {
      operation.abort();
      window.clearTimeout(retryTimer);
    };
  }, [provider, savedAnswer]);

  const shouldLoadDetails =
    provider === 'sign' &&
    state.phase === 'finished' &&
    !state.details &&
    !state.detailsUnavailable;
  useEffect(() => {
    if (!savedAnswer || !shouldLoadDetails) return;
    const operation = new AbortController();
    async function loadDetails(answer: Answer) {
      try {
        const contract = await withinDeadline(operation.signal, statusCheckTimeout, read);
        operation.signal.throwIfAborted();
        validateAnswer(contract, provider);
        if (contract.status !== answer.status) throw new Error('Contract status changed');
        details.current = contract;
        setState((current) =>
          current.phase === 'finished' ? { ...current, details: contract } : current,
        );
      } catch {
        if (!operation.signal.aborted) {
          setState((current) =>
            current.phase === 'finished' ? { ...current, detailsUnavailable: true } : current,
          );
        }
      }
    }

    void loadDetails(savedAnswer);
    return () => operation.abort();
  }, [provider, read, savedAnswer, shouldLoadDetails]);

  const check = useCallback(
    async (statusOnly = false, answerProblem?: Problem, allowRetry = false) => {
      active.current?.abort();
      const operation = new AbortController();
      active.current = operation;
      setRefreshing(true);
      let retry: Retry | undefined;
      let uncertain = unusedReservation.current !== undefined;
      let readingContractWithoutMarker = false;
      try {
        await withinDeadline(operation.signal, statusCheckTimeout, async (signal) => {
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
          if (raw !== null) {
            setState((current) =>
              current.phase === 'loading' ? { phase: 'reading-result' } : current,
            );
          }
          let resultOnly = raw !== null || statusOnly;
          while (true) {
            uncertain = raw !== null;
            const marker = parseMarker(raw, provider);
            retry = raw !== null && marker?.owner === owner ? { marker, raw } : undefined;
            readingContractWithoutMarker = provider === 'sign' && raw === null && !resultOnly;
            const view = resultOnly ? undefined : await read(signal);
            const answer = view ?? (await readStatus(signal));
            signal.throwIfAborted();
            validateAnswer(answer, provider);
            readingContractWithoutMarker = false;
            if (confirmed.current) return;
            if (view) details.current = view;
            if (isResult(answer.status)) {
              finish(answer, submitted.current ?? retry?.marker.outcome);
              return;
            }
            const current = localStorage.getItem(slot);
            if (current !== raw) {
              raw = current;
              resultOnly = true;
              continue;
            }
            if (!details.current && (raw === null || retry?.marker.outcome === 'signed')) {
              resultOnly = false;
              continue;
            }
            const problem = reservationProblem.current ?? answerProblem;
            setState((current) => {
              if (current.phase === 'finished') return current;
              return raw !== null
                ? { phase: 'recovery', pending: true, retry, details: details.current, problem }
                : details.current
                  ? { phase: 'open', view: details.current, problem }
                  : current;
            });
            return;
          }
        });
      } catch (error) {
        if (operation.signal.aborted || confirmed.current) return;
        if (readingContractWithoutMarker) {
          // A reload can have no marker once cleanup has succeeded.
          const answer = await withinDeadline(
            operation.signal,
            statusCheckTimeout,
            async (signal) => {
              const answer = await readStatus(signal);
              validateAnswer(answer, provider);
              return answer;
            },
          ).catch(() => undefined);
          if (operation.signal.aborted) return;
          if (answer && isResult(answer.status)) {
            finish(answer, submitted.current, true);
            return;
          }
        }
        const problem = providerProblem(error);
        if (problem.unavailable) details.current = undefined;
        setState((current) => {
          if (current.phase === 'finished') return current;
          if (problem.unavailable) return { phase: 'error', problem };
          const visibleProblem = reservationProblem.current ?? problem;
          if (uncertain || current.phase === 'recovery') {
            const canRetry =
              allowRetry ||
              error instanceof ProviderTimeout ||
              (current.phase === 'recovery' && current.retry?.raw === retry?.raw);
            return {
              phase: 'recovery',
              pending: false,
              retry: canRetry ? retry : undefined,
              details: details.current,
              problem: visibleProblem,
            };
          }
          return current.phase === 'open'
            ? { ...current, problem: visibleProblem }
            : { phase: 'error', problem: visibleProblem };
        });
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
    if (locked.current || active.current || confirmed.current) return;
    const retry = state.phase === 'recovery' ? state.retry : undefined;
    if (state.phase !== 'open' && !retry) return;
    if (retry && retry.marker.outcome !== outcome) return;
    const slot = storageKey.current;
    const owner = ownerKey.current;
    if (!slot || !owner || !navigator.locks) {
      setState({ phase: 'error', problem: describeProblem(new SessionFenceError('unavailable')) });
      return;
    }
    if (outcome === 'signed' && !signature) return;
    locked.current = true;
    setSaving(true);
    submitted.current = outcome;
    reservationProblem.current = undefined;
    const operation = new AbortController();
    const { signal } = operation;
    active.current = operation;
    let claim: Retry | undefined;
    let dispatched = false;
    try {
      const saved = await withinDeadline(signal, answerTimeout, async (signal) => {
        const existing = await changeMarker(
          slot,
          async (current) => {
            if (current !== (retry?.raw ?? null)) return;
            if (!retry) {
              // Another tab may have saved an answer and removed its marker before we heard about it.
              const answer = await withinDeadline(signal, statusCheckTimeout, readStatus);
              signal.throwIfAborted();
              validateAnswer(answer, provider);
              if (isResult(answer.status)) return answer;
              if (localStorage.getItem(slot) !== null) return;
            }
            const marker = retry
              ? { ...retry.marker, retried: true }
              : { owner, answerId: crypto.randomUUID(), outcome, retried: false };
            const raw = JSON.stringify(marker);
            if (current !== raw) {
              try {
                localStorage.setItem(slot, raw);
                // Keep the candidate for cleanup if writing succeeds but readback fails.
                if (!retry) unusedReservation.current = raw;
                if (localStorage.getItem(slot) !== raw) throw new Error('Answer marker changed');
              } catch (error) {
                reservationProblem.current = storageProblem(outcome);
                throw error;
              }
            }
            claim = { marker, raw };
          },
          signal,
        );
        signal.throwIfAborted();
        if (existing || !claim) return existing;
        return sendAnswer(
          scope.forWrite(() => {
            dispatched = true;
            unusedReservation.current = undefined;
          }),
          ref,
          claim.marker,
          signature,
          signal,
        );
      });
      if (saved !== undefined) validateAnswer(saved, provider);
      if (!saved || !isResult(saved.status)) {
        await check(true);
        return;
      }
      signal.throwIfAborted();
      finish(saved, outcome);
    } catch (error) {
      if (signal.aborted) return;
      const problem = reservationProblem.current ?? providerProblem(error);
      const refused =
        problem.reason === 'signature_mismatch' ||
        problem.reason === 'not_found' ||
        problem.reason === 'expired';
      if (!retry && dispatched && refused) {
        // Only the first request is known to have been refused. A retry changes the raw marker.
        unusedReservation.current = claim?.raw;
      }
      if (unusedReservation.current !== undefined) {
        let removed: boolean;
        try {
          removed = await withinDeadline(signal, statusCheckTimeout, (signal) =>
            releaseReservation(slot, signal),
          );
        } catch {
          if (!signal.aborted) setState({ phase: 'recovery', pending: false, problem });
          return;
        }
        if (signal.aborted) return;
        if (!removed && !reservationProblem.current) {
          await check(true, problem);
          return;
        }
      }
      if (state.phase === 'open' && (!dispatched || refused)) {
        if (problem.unavailable) details.current = undefined;
        setState(problem.unavailable ? { phase: 'error', problem } : { ...state, problem });
      } else if (error instanceof ProviderTimeout) {
        setState({
          phase: 'recovery',
          pending: false,
          retry: claim ?? retry,
          details: details.current,
          problem,
        });
      } else {
        await check(
          true,
          problem.uncertain || problem.unavailable ? undefined : problem,
          Boolean(retry),
        );
      }
    } finally {
      if (active.current === operation) active.current = null;
      locked.current = false;
      setSaving(false);
    }
  }

  return { state, saving, refreshing, answer, check, statusButton };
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

type StatusProps = {
  state: State<View>;
  check: () => Promise<void>;
  answer: (outcome: Outcome) => Promise<void>;
  busy: boolean;
  refreshing: boolean;
  statusButton: RefObject<HTMLButtonElement | null>;
  showSigningProblem?: boolean;
};

function Status(props: StatusProps) {
  const { state } = props;
  const heading = useRef<HTMLHeadingElement>(null);
  const announced = useRef(false);
  const [announcement, setAnnouncement] = useState('');
  const finished = state.phase === 'finished' ? state : undefined;
  const result =
    finished && isResult(finished.answer.status) ? results[finished.answer.status] : undefined;
  const moveFocus = finished?.moveFocus;
  const different = finished?.different;
  const differentAnswerId = useId();

  useLayoutEffect(() => {
    if (!result || announced.current) return;
    announced.current = true;
    if (moveFocus && document.activeElement === document.body) {
      heading.current?.focus();
      if (document.activeElement === heading.current) return;
    }
    setAnnouncement(
      `${different ? 'A different answer was already saved. ' : 'Saved result: '}${result}`,
    );
  }, [different, moveFocus, result]);

  return (
    <>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {finished && result ? (
        <Card>
          <div className="flex flex-col items-start gap-3">
            {different && (
              <p id={differentAnswerId} className="text-ink-muted">
                A different answer was already saved.
              </p>
            )}
            <h2
              ref={heading}
              tabIndex={-1}
              aria-describedby={different ? differentAnswerId : undefined}
              className="font-heading text-[1.75rem] leading-tight tracking-[-0.01em]"
            >
              {result}
            </h2>
            {finished.detailsUnavailable && <p>Contract details are unavailable.</p>}
            <BackLink href={returnLink(finished.answer.returnUrl)} />
          </div>
        </Card>
      ) : (
        <StatusControls {...props} />
      )}
    </>
  );
}

function StatusControls({
  state,
  check,
  answer,
  busy,
  refreshing,
  statusButton,
  showSigningProblem = false,
}: StatusProps) {
  if (state.phase === 'loading') return <PageLoading title="demo details" />;
  if (state.phase === 'reading-result') {
    return (
      <>
        <p>{uncertainMessage}</p>
        <PageLoading title="the saved result" />
      </>
    );
  }
  if (state.phase === 'recovery') {
    const retryOutcome = state.retry?.marker.outcome;
    return (
      <Card>
        <div className="flex flex-col items-start gap-3">
          <p role="status" className="font-medium">
            {refreshing
              ? 'Checking whether your answer was saved…'
              : state.pending
                ? 'We haven’t received your answer yet.'
                : uncertainMessage}
          </p>
          <p>
            Your earlier click may still arrive.{' '}
            {retryOutcome === 'signed'
              ? 'To be safe, sign again above. If both arrive, we keep the first one.'
              : retryOutcome
                ? 'To be safe, send the same answer again. If both arrive, we keep the first one.'
                : 'Check again in a few seconds.'}
          </p>
          {(state.pending || retryOutcome) && (
            <p className="text-ink-muted">You can’t switch to a different answer now.</p>
          )}
          {state.problem && (retryOutcome !== 'signed' || showSigningProblem) && (
            <ProblemText problem={state.problem} />
          )}
          <div className="flex flex-wrap gap-3">
            {retryOutcome && retryOutcome !== 'signed' && (
              <>
                <p id="pending-answer" className="w-full text-ink-muted">
                  Answer to retry: {choices[retryOutcome]}
                </p>
                <Button
                  aria-describedby="pending-answer"
                  aria-disabled={busy}
                  onClick={() => answer(retryOutcome)}
                >
                  Try again
                </Button>
              </>
            )}
            <Button ref={statusButton} aria-disabled={busy} loading={refreshing} onClick={check}>
              Check status again
            </Button>
          </div>
          <BackLink href={fallback} />
        </div>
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
  return (
    <p className="text-[0.8125rem]">
      <TextLink href={href}>{label}</TextLink>
    </p>
  );
}

function Unavailable() {
  return (
    <>
      <ErrorState message="This link is unavailable or has expired." />
      <BackLink href={fallback} />
    </>
  );
}

/** Marks the page as a practice step, so nobody mistakes it for a real provider. */
function DemoNotice({ kind, children }: { kind: 'identity' | 'esign'; children: string }) {
  return (
    <ProviderNotice kind={kind} lead="Demo only: nothing here is real.">
      {children}
    </ProviderNotice>
  );
}

/** NFKD, case-folded, spaces collapsed; the server compares the same way. */
function normalizeName(value: string): string {
  return value.normalize('NFKD').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** What typing a name means here. Shown above the box (C28). */
const SIGN_INTENT = 'By typing my name I agree to sign this agreement electronically.';

export function FakeIdentity({ params }: PageProps) {
  const { ref } = params;
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <DemoNotice kind="identity">
        This is a practice identity check, so you do not provide any documents here. In production,
        Stripe Identity asks for a photo ID and a selfie.
      </DemoNotice>
      {validRef(ref) ? <IdentityPage providerRef={ref} /> : <Unavailable />}
    </div>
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
  const { state, saving, refreshing, answer, check, statusButton } = useFakePage(
    'identity',
    ref,
    get,
    read,
  );
  const busy = saving || refreshing;
  const [failing, setFailing] = useState(false);
  // Any other phase means they can't answer, or already have. A later return to
  // `open` must ask again, so this doesn't only hide the warning.
  if (failing && state.phase !== 'open') setFailing(false);
  return (
    <>
      <ConfirmDialog
        open={failing && state.phase === 'open'}
        onOpenChange={setFailing}
        title="Fail this identity check?"
        description="This is your final answer. You can’t change it, and this check can’t be reopened. Applications that need it can’t go ahead."
        confirmLabel="Fail check"
        tone="danger"
        // Closes before anything is saved, as on the signing page's Decline.
        onConfirm={() => {
          if (busy) throw new Error('The page is busy');
          setFailing(false);
          void answer('rejected');
        }}
        getErrorMessage={() => 'We’re checking for a saved answer. Wait a moment.'}
      />
      <Status
        state={state}
        check={() => check(true)}
        answer={answer}
        busy={busy}
        refreshing={refreshing}
        statusButton={statusButton}
      />
      {state.phase === 'open' && (
        <Card>
          <div className="flex flex-col items-start gap-4">
            <ActionRow>
              <Button variant="primary" aria-disabled={busy} onClick={() => answer('approved')}>
                {choices.approved}
              </Button>
              <Button aria-disabled={busy} onClick={() => !busy && setFailing(true)}>
                {choices.rejected}
              </Button>
            </ActionRow>
            {saving && <p role="status">Saving your answer…</p>}
            {state.problem && <ProblemText problem={state.problem} />}
            <BackLink href={returnLink(state.view.returnUrl)} />
          </div>
        </Card>
      )}
    </>
  );
}

export function FakeSign({ params }: PageProps) {
  const { ref } = params;
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <DemoNotice kind="esign">
        This is a placeholder agreement, not a contract. Your answer only applies to this demo. In
        production, agreements are signed through DocuSign.
      </DemoNotice>
      {validRef(ref) ? <SignPage providerRef={ref} /> : <Unavailable />}
    </div>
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
  const { state, saving, refreshing, answer, check, statusButton } = useFakePage(
    'sign',
    ref,
    read,
    readStatus,
  );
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
  const view =
    state.phase === 'open'
      ? state.view
      : state.phase === 'recovery' && state.retry?.marker.outcome === 'signed'
        ? state.details
        : undefined;
  const problem = 'problem' in state ? state.problem : undefined;
  const busy = saving || refreshing;
  const canSign = view !== undefined && hasTextToSign(view);

  const [declining, setDeclining] = useState(false);
  // Any other phase means they can't answer, or already have. A later return to
  // `open` must ask again, so this doesn't only hide the warning.
  if (declining && state.phase !== 'open') setDeclining(false);
  const declineButton = (
    <Button aria-disabled={busy} onClick={() => !busy && setDeclining(true)}>
      {choices.declined}
    </Button>
  );

  return (
    <>
      <ConfirmDialog
        open={declining && state.phase === 'open'}
        onOpenChange={setDeclining}
        title="Decline this agreement?"
        description="This is your answer for all your applications, and they can’t go ahead without a signed agreement. If you change your mind, contact us to reopen it."
        confirmLabel="Decline"
        tone="danger"
        // Closes before anything is saved. A Cancel button could look as if it
        // would undo an answer already sent. The dialog can't always close
        // itself, because it ignores the result if the app hides the page first.
        onConfirm={() => {
          if (busy) throw new Error('The page is busy');
          setDeclining(false);
          void answer('declined');
        }}
        getErrorMessage={() => 'We’re checking for a saved answer. Wait a moment.'}
      />
      {view && !canSign && (
        <Card title="You can't sign this agreement">
          <div className="flex flex-col items-start gap-3">
            <p>
              {missingText}
              {state.phase === 'open' && ' You can still decline it.'}
            </p>
            {state.phase === 'open' && (
              <>
                <div className="flex flex-wrap gap-3">{declineButton}</div>
                {saving && <p role="status">Saving your answer…</p>}
                {problem && <ProblemText problem={problem} />}
                <BackLink href={returnLink(state.view.returnUrl)} />
              </>
            )}
          </div>
        </Card>
      )}
      {view && canSign && <ContractDetails contract={view} />}
      {view && canSign && (
        <Card>
          <Form
            onSubmit={(data) => {
              if (busy) return;
              const signature = String(data.get('signature') ?? '').trim();
              if (
                !signature ||
                signature.length > 200 ||
                (state.phase === 'open' &&
                  normalizeName(signature) !== normalizeName(state.view.signerName))
              ) {
                setInvalidSignature('Type your name as it is shown (up to 200 characters).');
                return;
              }
              setInvalidSignature(undefined);
              return answer('signed', signature);
            }}
          >
            <p>{SIGN_INTENT}</p>
            <Field
              label="Your name"
              hint={`Type your name as shown: ${view.signerName}`}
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
              {state.phase === 'open' && declineButton}
            </div>
            {saving && <p role="status">Saving your answer…</p>}
            {problem && <ProblemText problem={problem} />}
          </Form>
          {state.phase === 'open' && (
            <div className="mt-4">
              <BackLink href={returnLink(state.view.returnUrl)} />
            </div>
          )}
        </Card>
      )}
      <Status
        state={state}
        check={() => check(true)}
        answer={answer}
        busy={busy}
        refreshing={refreshing}
        statusButton={statusButton}
        showSigningProblem={!view || !canSign}
      />
      {state.phase === 'finished' && state.details && <ContractDetails contract={state.details} />}
      {!view &&
        signatureDraft &&
        (state.phase === 'reading-result' || state.phase === 'recovery') && (
          <Field label="Name you entered">
            <Input value={signatureDraft} readOnly />
          </Field>
        )}
    </>
  );
}

function ContractDetails({ contract }: { contract: Contract }) {
  if (!hasTextToSign(contract)) {
    return (
      <Card title="Agreement text unavailable">
        <p>{missingText}</p>
      </Card>
    );
  }
  return (
    <Card title="Placeholder agreement (demo)">
      <p className="rounded-lg border border-line bg-subtle p-4 text-[0.875rem] leading-relaxed whitespace-pre-wrap wrap-anywhere">
        {contractText(contract.html)}
      </p>
    </Card>
  );
}
