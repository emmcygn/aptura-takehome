import { Button, Card, ErrorState, Field, Form, Input, TextLink } from '@aptura/ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ProblemText } from './auth';
import { PageLoading } from './page-view';
import type { PageProps } from './pages';
import { describeProblem } from './problems';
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
const uncertainWrites = new WeakMap<ApiScope, Set<string>>();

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

function useFakePage<T extends View>(
  scope: ApiScope,
  key: string,
  read: (signal: AbortSignal) => Promise<T>,
) {
  const [state, setState] = useState<State<T>>({ phase: 'loading' });
  const [saving, setSaving] = useState(false);
  const active = useRef<AbortController | null>(null);
  const locked = useRef(false);

  const check = useCallback(
    async (attempts = 1, original?: Problem) => {
      active.current?.abort();
      const operation = new AbortController();
      active.current = operation;
      const uncertain = uncertainWrites.get(scope)?.has(key) ?? false;
      setState({ phase: uncertain ? 'reading-result' : 'loading' });
      try {
        for (let attempt = 0; attempt < attempts; attempt++) {
          const view = await read(operation.signal);
          if (operation.signal.aborted) return;
          if (typeof view.returnUrl !== 'string') throw new Error('Invalid provider response');
          if (isResult(view.status)) {
            uncertainWrites.get(scope)?.delete(key);
            setState({ phase: 'finished', answer: view, details: view });
            return;
          }
          if (view.status !== 'pending' && view.status !== 'sent')
            throw new Error('Invalid provider status');
          if (!uncertain) {
            setState({ phase: 'open', view });
            return;
          }
        }
        setState({ phase: 'uncertain', problem: original });
      } catch (error) {
        if (!operation.signal.aborted) {
          const problem = describeProblem(error, 'fake');
          setState({ phase: uncertain ? 'uncertain' : 'error', problem });
        }
      }
    },
    [key, read, scope],
  );

  useEffect(() => {
    void check();
    return () => active.current?.abort();
  }, [check]);

  async function answer(send: (signal: AbortSignal) => Promise<Answer>) {
    if (locked.current || state.phase !== 'open') return;
    locked.current = true;
    setSaving(true);
    const operation = new AbortController();
    active.current = operation;
    const records = uncertainWrites.get(scope) ?? new Set<string>();
    uncertainWrites.set(scope, records);
    records.add(key);
    try {
      const saved = await send(operation.signal);
      if (!operation.signal.aborted) {
        if (!isResult(saved.status) || typeof saved.returnUrl !== 'string') {
          throw new Error('Unknown saved result');
        }
        records.delete(key);
        setState({ phase: 'finished', answer: saved, details: state.view });
      }
    } catch (error) {
      if (operation.signal.aborted) return;
      const problem = describeProblem(error, 'fake');
      if (
        problem.uncertain ||
        problem.unavailable ||
        problem.reason === 'try_again' ||
        problem.reason === 'conflict'
      ) {
        await check(2, problem.retryable ? problem : undefined);
      } else {
        records.delete(key);
        setState({ phase: 'open', view: state.view, problem });
      }
    } finally {
      locked.current = false;
      setSaving(false);
    }
  }

  return { state, saving, answer, check };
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
  const provider = rpc.fakeProviders.identity;
  const read = useCallback(
    (signal: AbortSignal) => rpc.fakeProviders.identity.get.query({ ref }, { signal }),
    [rpc, ref],
  );
  const { state, saving, answer, check } = useFakePage(scope, `identity:${ref}`, read);
  if (state.phase !== 'open') return <Status state={state} check={check} />;
  return (
    <Card>
      <div className="flex flex-wrap gap-3">
        <Button
          variant="primary"
          aria-disabled={saving}
          onClick={() =>
            answer((signal) => provider.resolve.mutate({ ref, outcome: 'approved' }, { signal }))
          }
        >
          Approve identity check
        </Button>
        <Button
          aria-disabled={saving}
          onClick={() =>
            answer((signal) => provider.resolve.mutate({ ref, outcome: 'rejected' }, { signal }))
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
  const provider = rpc.fakeProviders.esign;
  const read = useCallback(
    async (signal: AbortSignal) => {
      const view = await rpc.fakeProviders.esign.get.query({ ref }, { signal });
      if (typeof view.html !== 'string' || typeof view.signerName !== 'string')
        throw new Error('Invalid contract response');
      return view;
    },
    [rpc, ref],
  );
  const { state, saving, answer, check } = useFakePage(scope, `sign:${ref}`, read);
  const [signatureDraft, setSignatureDraft] = useState('');
  const [invalidSignature, setInvalidSignature] = useState<string>();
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
            return answer((signal) => provider.sign.mutate({ ref, signature }, { signal }));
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
            <Button type="submit" variant="primary" aria-disabled={saving}>
              Sign demo contract
            </Button>
            <Button
              aria-disabled={saving}
              onClick={() => answer((signal) => provider.decline.mutate({ ref }, { signal }))}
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
