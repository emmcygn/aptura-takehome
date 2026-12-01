import { Button, Card, ErrorState, Field, Form, Input, TextLink } from '@aptura/ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ProblemText } from './auth';
import { PageLoading } from './page-view';
import type { PageProps } from './pages';
import { SessionFenceError, describeProblem } from './problems';
import { safeReturnPath } from './return-path';
import { usePrivateApi } from './router';
import type { ApiScope } from './trpc';

type Rpc = ApiScope['rpc'];
type Identity = Awaited<ReturnType<Rpc['fakeProviders']['identity']['get']['query']>>;
type Contract = Awaited<ReturnType<Rpc['fakeProviders']['esign']['get']['query']>>;
type View = Identity | Contract;
type Answer = Pick<View, 'status' | 'returnUrl'>;
type Problem = ReturnType<typeof describeProblem>;

const uncertainMessage = "We don't know yet if your answer was saved";
const answerPrefix = 'aptura:expert:fake-answer:';

async function answerKey(ref: string) {
  // The provider reference is private. Persist only a digest and a random marker.
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ref));
  return (
    answerPrefix +
    new Uint8Array(digest).reduce((key, byte) => key + byte.toString(16).padStart(2, '0'), '')
  );
}

function releaseAnswer(key: string, marker: string | null) {
  if (marker === null) return;
  return navigator.locks.request(key, () => {
    if (localStorage.getItem(key) === marker) localStorage.removeItem(key);
  });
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

type State<T> =
  | { phase: 'loading' }
  | { phase: 'reading-result' }
  | { phase: 'uncertain'; problem?: Problem }
  | { phase: 'error'; problem: Problem }
  | { phase: 'open'; view: T; problem?: Problem }
  | { phase: 'finished'; answer: Answer; details: T };

function useFakePage<T extends View>(key: string, read: (signal: AbortSignal) => Promise<T>) {
  const [state, setState] = useState<State<T>>({ phase: 'loading' });
  const scope = usePrivateApi();
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const active = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const storageKey = useRef<string | undefined>(undefined);

  const check = useCallback(
    async (attempts = 1, original?: Problem, keepOpen = false) => {
      active.current?.abort();
      const operation = new AbortController();
      active.current = operation;
      setRefreshing(true);
      let uncertain = false;
      try {
        const slot = await answerKey(key);
        if (operation.signal.aborted) return;
        storageKey.current = slot;
        const marker = localStorage.getItem(slot);
        uncertain = marker !== null;
        setState((current) =>
          keepOpen && current.phase === 'open'
            ? current
            : uncertain
              ? { phase: 'reading-result' }
              : current.phase === 'open' || current.phase === 'finished'
                ? current
                : { phase: 'loading' },
        );
        for (let attempt = 0; attempt < attempts; attempt++) {
          const view = await read(operation.signal);
          if (operation.signal.aborted) return;
          if (typeof view.returnUrl !== 'string') throw new Error('Invalid provider response');
          if (isResult(view.status)) {
            await releaseAnswer(slot, marker);
            if (operation.signal.aborted) return;
            setState({ phase: 'finished', answer: view, details: view });
            return;
          }
          if (view.status !== 'pending' && view.status !== 'sent')
            throw new Error('Invalid provider status');
          uncertain = localStorage.getItem(slot) !== null;
          if (!uncertain) {
            setState({ phase: 'open', view });
            return;
          }
        }
        setState({ phase: 'uncertain', problem: original });
      } catch (error) {
        if (!operation.signal.aborted) {
          const problem = describeProblem(error, 'fake');
          setState({ phase: uncertain && !problem.unavailable ? 'uncertain' : 'error', problem });
        }
      } finally {
        if (active.current === operation) {
          active.current = null;
          setRefreshing(false);
        }
      }
    },
    [key, read],
  );

  useEffect(() => {
    if (!locked.current) void check();
    const onStorage = (event: StorageEvent) => {
      if (!locked.current && (event.key === null || event.key === storageKey.current)) {
        void check(1, undefined, true);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      // Activity also cleans up effects while the session cover is up. Let an
      // answer finish, with its reply still subject to the session fence.
      if (!locked.current) active.current?.abort();
    };
  }, [check]);

  async function answer(send: (rpc: Rpc, signal: AbortSignal) => Promise<Answer>) {
    if (locked.current || active.current || state.phase !== 'open') return;
    locked.current = true;
    setSaving(true);
    const operation = new AbortController();
    active.current = operation;
    const slot = storageKey.current;
    const marker = crypto.randomUUID();
    let claimed = false;
    let dispatched = false;
    try {
      if (!slot || !navigator.locks) throw new SessionFenceError('unavailable');
      try {
        claimed = await navigator.locks.request(slot, { signal: operation.signal }, () => {
          operation.signal.throwIfAborted();
          if (localStorage.getItem(slot) !== null) return false;
          localStorage.setItem(slot, marker);
          if (localStorage.getItem(slot) !== marker) throw new SessionFenceError('unavailable');
          return true;
        });
      } catch {
        throw new SessionFenceError('unavailable');
      }
      if (!claimed) {
        await check();
        return;
      }
      if (operation.signal.aborted) {
        await releaseAnswer(slot, marker);
        return;
      }
      const rpc = scope.forWrite(() => {
        dispatched = true;
      });
      const saved = await send(rpc, operation.signal);
      if (!operation.signal.aborted) {
        if (!isResult(saved.status) || typeof saved.returnUrl !== 'string') {
          throw new Error('Unknown saved result');
        }
        await releaseAnswer(slot, marker);
        if (!operation.signal.aborted)
          setState({ phase: 'finished', answer: saved, details: state.view });
      }
    } catch (error) {
      const problem = describeProblem(error, 'fake');
      if (!claimed || !slot) {
        if (!operation.signal.aborted) setState({ phase: 'error', problem });
      } else if (
        !dispatched ||
        (!problem.unavailable &&
          !problem.uncertain &&
          problem.reason !== 'try_again' &&
          problem.reason !== 'conflict')
      ) {
        try {
          await releaseAnswer(slot, marker);
          if (!operation.signal.aborted) setState({ phase: 'open', view: state.view, problem });
        } catch {
          if (!operation.signal.aborted) setState({ phase: 'uncertain', problem });
        }
      } else if (!operation.signal.aborted) {
        if (problem.unavailable) setState({ phase: 'error', problem });
        else await check(2, problem.retryable ? problem : undefined);
      }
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

function Status({
  state,
  check,
}: {
  state: Exclude<State<View>, { phase: 'open' }>;
  check: () => Promise<void>;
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
  if (state.phase === 'uncertain') {
    return (
      <Card>
        <p role="status">{uncertainMessage}</p>
        <p>
          A pending status can mean your answer is still saving. This browser blocks another answer
          while it checks your saved result. Another browser may still offer an answer. Only the
          first saved answer counts.
        </p>
        {state.problem && <ProblemText problem={state.problem} />}
        <Button onClick={() => check()}>Check status again</Button>
        <BackLink href={fallback} />
      </Card>
    );
  }
  if (state.phase === 'finished' && isResult(state.answer.status)) {
    return (
      <Card>
        <p role="status">{results[state.answer.status]}</p>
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
    (signal: AbortSignal) => rpc.fakeProviders.identity.get.query({ ref }, { signal }),
    [rpc, ref],
  );
  const { state, saving, refreshing, answer, check } = useFakePage(`identity:${ref}`, read);
  if (state.phase !== 'open') return <Status state={state} check={check} />;
  return (
    <Card>
      <div className="flex flex-wrap gap-3">
        <Button
          variant="primary"
          aria-disabled={saving || refreshing}
          onClick={() =>
            answer((rpc, signal) =>
              rpc.fakeProviders.identity.resolve.mutate({ ref, outcome: 'approved' }, { signal }),
            )
          }
        >
          Approve identity check
        </Button>
        <Button
          aria-disabled={saving || refreshing}
          onClick={() =>
            answer((rpc, signal) =>
              rpc.fakeProviders.identity.resolve.mutate({ ref, outcome: 'rejected' }, { signal }),
            )
          }
        >
          Fail identity check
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
      if (typeof view.html !== 'string' || typeof view.signerName !== 'string')
        throw new Error('Invalid contract response');
      return view;
    },
    [rpc, ref],
  );
  const { state, saving, refreshing, answer, check } = useFakePage(`sign:${ref}`, read);
  const [signatureDraft, setSignatureDraft] = useState('');
  const [invalidSignature, setInvalidSignature] = useState<string>();
  const unavailable = state.phase === 'error' && state.problem.unavailable;
  useEffect(() => {
    if (unavailable) {
      setSignatureDraft('');
      setInvalidSignature(undefined);
    }
  }, [unavailable]);
  if (state.phase === 'finished') {
    return (
      <>
        <Status state={state} check={check} />
        <ContractDetails html={state.details.html} />
      </>
    );
  }
  if (state.phase !== 'open') {
    return (
      <>
        <Status state={state} check={check} />
        {signatureDraft && (state.phase === 'reading-result' || state.phase === 'uncertain') && (
          <Field label="Name you entered">
            <Input value={signatureDraft} readOnly />
          </Field>
        )}
      </>
    );
  }
  const { view, problem } = state;

  return (
    <>
      <ContractDetails html={view.html} />
      <Card>
        <Form
          onSubmit={(data) => {
            if (saving || refreshing) return;
            const signature = String(data.get('signature') ?? '').trim();
            if (
              !signature ||
              signature.length > 200 ||
              signature.toLowerCase() !== view.signerName.trim().toLowerCase()
            ) {
              setInvalidSignature('Type your name as it is shown (up to 200 characters).');
              return;
            }
            setInvalidSignature(undefined);
            return answer((rpc, signal) =>
              rpc.fakeProviders.esign.sign.mutate({ ref, signature }, { signal }),
            );
          }}
        >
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
            <Button type="submit" variant="primary" aria-disabled={saving || refreshing}>
              Sign demo contract
            </Button>
            <Button
              aria-disabled={saving || refreshing}
              onClick={() =>
                answer((rpc, signal) => rpc.fakeProviders.esign.decline.mutate({ ref }, { signal }))
              }
            >
              Decline demo contract
            </Button>
          </div>
          {saving && <p role="status">Saving your answer…</p>}
          {problem && <ProblemText problem={problem} />}
        </Form>
        <BackLink href={returnLink(view.returnUrl)} />
      </Card>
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
