import {
  Button,
  Card,
  Checkbox,
  ErrorState,
  formatDateTime,
  TextLink,
  type ProviderMode,
} from '@aptura/ui';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { describeProblem } from '../../problems';
import { useProviderMode } from '../../provider-modes';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { isGone } from './application-text';
import { useRefreshOnFocus, withLimit } from './use-refresh';

type Scope = ReturnType<typeof usePrivateApi>;
export type Proof = Awaited<ReturnType<Scope['rpc']['onboarding']['myProof']['query']>>;
type Kind = 'identity' | 'contract';
const BOTH: readonly Kind[] = ['identity', 'contract'];
type Action = 'open' | 'check' | 'pdf';
type Offer = 'start' | 'continue' | 'details' | null;
type Reply<T> = { value: T } | { error: unknown };
/** `reply` is there once the action has one, even before its status read ends. */
type Working = { kind: Kind; action: Action; reply?: Reply<unknown> };

const uncertainText = (kind: Kind, action: Action) =>
  `We don’t know if our request to ${action} your ${kind === 'identity' ? 'identity check' : 'agreement'} worked. If you can’t see a new status, come back later.`;
const NOTHING = 'There’s nothing you can do here right now.';
const CHANGED = 'This has changed, so we didn’t open it. Check the latest status.';
const NOT_OPENED = 'Your request worked, but we didn’t open it. Check the latest status.';
const CANNOT_OPEN = 'We can’t open this link right now.';
const CONTACT = 'Contact the Aptura team.';
/** Draft privacy page (lane A). Placeholder until counsel signs it off. */
const PRIVACY_URL = '/legal/privacy';

/**
 * The only replies whose result is known, each with the only status it can
 * have. The words are fixed, so server and provider messages are never shown.
 * Start can save its work and then return `try_again` or `stale_state`, so
 * neither is here.
 */
const REFUSALS: Readonly<Partial<Record<string, { status: number; text: string }>>> = {
  agreement_text_refused: { status: 412, text: `We can’t prepare your agreement. ${CONTACT}` },
  rate_limited: { status: 429, text: 'Too many attempts. Please come back later.' },
  signing_unavailable: {
    status: 412,
    text: 'Signing isn’t available right now. Please come back later.',
  },
  step_done: { status: 412, text: 'You have already completed this.' },
  step_locked: {
    status: 412,
    text: 'You can’t start this right now. Check the latest status.',
  },
  steps_unfinished: {
    status: 412,
    text: 'Add your legal name and country to your profile first.',
  },
  template_missing: { status: 412, text: `The agreement isn’t ready yet. ${CONTACT}` },
};

function refusalText(error: unknown): string | null {
  const { reason, status } = describeProblem(error);
  const refusal = REFUSALS[reason ?? ''];
  return refusal !== undefined && refusal.status === status ? refusal.text : null;
}

function failureText(kind: Kind, action: Action, error: unknown): string {
  // Opening a PDF changes nothing, so it doesn't matter if it worked.
  if (action === 'pdf') return 'We can’t open the PDF right now.';
  return refusalText(error) ?? uncertainText(kind, action);
}

/**
 * The browser is signed in to another account. The server refused this request
 * before doing anything, which says nothing about earlier requests.
 */
const isOtherAccount = (error: unknown) => describeProblem(error).reason === 'account_changed';

const OTHER_ACCOUNT = 'You’re signed in to a different account. Reload the page.';
const STILL_UNCLEAR = 'We don’t know if an earlier request worked.';

/** How long to wait before reading the status again. */
const RETRY_MS = 500;

/** Waits, but stops early if the signal does. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = window.setTimeout(done, ms);
    signal.addEventListener('abort', done);
    if (signal.aborted) done();
  });
}

const LOST_REASONS = ['account_blocked', 'session_changed'];

/** The same rule for every request, so no reply can leave private data on the page. */
const isLost = (error: unknown) =>
  isGone(error) ||
  isOtherAccount(error) ||
  LOST_REASONS.includes(describeProblem(error).reason ?? '');

/** Whether an action could have worked, going by its reply so far. */
function isUnclear({ action, reply }: Working): boolean {
  if (action === 'pdf') return false;
  if (reply === undefined) return true;
  return 'error' in reply && !isOtherAccount(reply.error) && refusalText(reply.error) === null;
}

const fieldOf = (reply: unknown, name: string): unknown =>
  typeof reply === 'object' && reply !== null ? Reflect.get(reply, name) : undefined;

/** Only a web page. Anything else, such as `javascript:`, is never opened. */
function webLink(reply: unknown): string | null {
  const url = fieldOf(reply, 'url');
  if (typeof url !== 'string' || !URL.canParse(url)) return null;
  return ['http:', 'https:'].includes(new URL(url).protocol) ? url : null;
}

const STATES = {
  none: true,
  starting: true,
  open: true,
  waiting: true,
  rejected: true,
  current: true,
  expired: true,
} satisfies Record<Proof[Kind]['state'], true>;
const NEXT_ACTIONS = {
  start: true,
  continue: true,
  check_again: true,
  wait_for_team: true,
  none: true,
} satisfies Record<Proof[Kind]['nextAction'], true>;
const STOPPED = {
  declined: true,
  text_refused: true,
} satisfies Record<NonNullable<Proof['contract']['stopped']>, true>;

const VIEW_FIELDS = [
  'state',
  'operationId',
  'expiresAt',
  'waitingSince',
  'nextAction',
  'canContinue',
];
const CONTRACT_FIELDS = ['signedContractId', 'stopped', 'missingDetails', 'available'];

function hasExactly(value: unknown, fields: string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

const isOneOf = (value: unknown, names: object) =>
  typeof value === 'string' && Object.hasOwn(names, value);
const isTextOrNull = (value: unknown) => value === null || typeof value === 'string';

const isView = (view: Record<string, unknown>) =>
  isOneOf(view.state, STATES) &&
  isOneOf(view.nextAction, NEXT_ACTIONS) &&
  isTextOrNull(view.operationId) &&
  isTextOrNull(view.expiresAt) &&
  isTextOrNull(view.waitingSince) &&
  typeof view.canContinue === 'boolean';

/** Only exactly what the API returns. Anything else counts as a failed read. */
function isProof(value: unknown): value is Proof {
  if (!hasExactly(value, ['identity', 'contract'])) return false;
  const { identity, contract } = value;
  return (
    hasExactly(identity, VIEW_FIELDS) &&
    isView(identity) &&
    hasExactly(contract, [...VIEW_FIELDS, ...CONTRACT_FIELDS]) &&
    isView(contract) &&
    isTextOrNull(contract.signedContractId) &&
    (contract.stopped === null || isOneOf(contract.stopped, STOPPED)) &&
    typeof contract.missingDetails === 'boolean' &&
    typeof contract.available === 'boolean'
  );
}

const isLive = ({ state }: Proof[Kind]) => state === 'open' || state === 'waiting';

/**
 * What to offer besides Check again. The text and buttons both come from this,
 * so they always match. Fields that don't match each other offer nothing.
 */
function offerFor(kind: Kind, { [kind]: view, contract }: Proof): Offer {
  const { state, nextAction, canContinue } = view;
  if (kind === 'contract' && !contract.available) return null;
  const canStart = nextAction === 'start' && !canContinue;
  switch (state) {
    case 'open':
      return canContinue && nextAction === 'continue' ? 'continue' : null;
    case 'waiting':
      return canContinue && nextAction === 'check_again' ? 'continue' : null;
    case 'starting':
      return canStart ? 'continue' : null;
    case 'none':
    case 'expired':
      if (!canStart) return null;
      return kind === 'contract' && contract.missingDetails ? 'details' : 'start';
    case 'rejected':
    case 'current':
      return null;
  }
}

/** This item has its final answer, so an earlier open or check no longer matters. */
const isSettled = (action: Action, { state }: Proof[Kind]) =>
  action !== 'pdf' && (state === 'current' || state === 'rejected');

/** Whether the server would return this item's saved link. */
const canOpen = (kind: Kind, proof: Proof) =>
  isLive(proof[kind]) && offerFor(kind, proof) === 'continue';

async function settle<T>(request: () => Promise<T>): Promise<Reply<T>> {
  try {
    return { value: await request() };
  } catch (error) {
    return { error };
  }
}

/** Gives all of `work` one time limit. Then its signal stops, so it can't do any more. */
async function within(life: AbortSignal, work: (signal: AbortSignal) => Promise<void>) {
  const stop = new AbortController();
  const limit = withLimit(work(AbortSignal.any([life, stop.signal])));
  life.addEventListener('abort', limit.cancel, { once: true });
  await limit.result;
  life.removeEventListener('abort', limit.cancel);
  stop.abort();
}

/**
 * Identity and signing. Starts again from nothing when the session or account
 * changes. Change `savedAnswers` after each offer answer that is known to be
 * saved. Each change starts a new status read.
 */
export function ProofSection({
  openLink = (url) => window.location.assign(url),
  savedAnswers = 0,
  kinds = BOTH,
}: {
  openLink?: (url: string) => void;
  savedAnswers?: number;
  /**
   * Which checks to show. Profile → ID check shows the identity check; Onboarding shows the
   * agreement and links to Profile for the identity check. Both are still read together.
   */
  kinds?: readonly Kind[];
}) {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const [session, setSession] = useState({ scope, number: 0 });
  if (session.scope !== scope) {
    setSession({ scope, number: session.number + 1 });
    return null;
  }
  return (
    <Proofs
      key={`${session.number}:${accountId}`}
      scope={scope}
      accountId={accountId}
      openLink={openLink}
      savedAnswers={savedAnswers}
      kinds={kinds}
    />
  );
}

/**
 * Reads the status itself instead of through the query cache. If a cached read
 * is replaced, it can return the old status as if it were new.
 *
 * Its key means it only ever has one scope and account. Every request says
 * which account that is, so the server can refuse it if the cookie has changed.
 */
function Proofs({
  scope,
  accountId,
  openLink,
  savedAnswers,
  kinds,
}: {
  scope: Scope;
  accountId: string;
  openLink: (url: string) => void;
  savedAnswers: number;
  kinds: readonly Kind[];
}) {
  const forAccount = { expectedExpertId: accountId };
  const [data, setData] = useState<Proof | null>(null);
  /** Why the latest read failed. Anything still shown may be out of date. */
  const [readProblem, setReadProblem] = useState<string | null>(null);
  /** Why nothing can be shown. They can only try again if this page could still be right. */
  const [revoked, setRevoked] = useState<{ text: string; canRetry: boolean } | null>(null);
  /** Kinds with an action that may have worked. Only a later success clears one. */
  const unclear = useRef(new Set<Kind>());
  const [busy, setBusy] = useState<{ kind: Kind; action: Action } | null>(null);
  const [problems, setProblems] = useState<Partial<Record<Kind, { action: Action; text: string }>>>(
    {},
  );
  const setProblem = (kind: Kind, problem?: { action: Action; text: string }) =>
    setProblems((current) => ({ ...current, [kind]: problem }));
  const clearSettled = (kind: Kind, view: Proof[Kind]) =>
    setProblems((current) => {
      const problem = current[kind];
      return problem !== undefined && isSettled(problem.action, view)
        ? { ...current, [kind]: undefined }
        : current;
    });
  /** Set straight away, because two clicks can arrive before the page renders again. */
  const working = useRef<Working | null>(null);
  /** The newest read. Its signal stops when the read ends, or runs out of time. */
  const latestRead = useRef<AbortSignal | null>(null);
  /** Everything in progress stops when this ends. Late replies are then ignored. */
  const lifetime = useRef<AbortController | null>(null);
  const focusAfter = useRef<Kind | null>(null);
  const statusRefs = {
    identity: useRef<HTMLDivElement>(null),
    contract: useRef<HTMLDivElement>(null),
  };

  const { onboarding, files } = scope.rpc;
  /**
   * Stripe Identity takes a photo ID and a selfie and matches the faces, which is
   * biometric data. Before we send anyone there they read what happens and agree (C3,
   * BIO-1). Only the built-in practice check, which collects nothing, skips this. While
   * the mode is unknown, the step shows.
   */
  const identityMode = useProviderMode('identity');
  const needsConsent = identityMode !== 'practice';
  const [consentOpen, setConsentOpen] = useState(false);
  const [consented, setConsented] = useState(false);

  /**
   * Hides and clears everything, and stops everything in progress. Called as
   * soon as a refusal arrives, even if its request was stopped. A new scope or
   * account has its own copy of this component, so this can't affect it.
   */
  const revoke = (error: unknown) => {
    const current = working.current;
    if (current !== null && isUnclear(current)) unclear.current.add(current.kind);
    lifetime.current?.abort();
    working.current = null;
    setBusy(null);
    setProblems({});
    setReadProblem(null);
    setData(null);
    if (isOtherAccount(error)) {
      const text = unclear.current.size === 0 ? OTHER_ACCOUNT : `${OTHER_ACCOUNT} ${STILL_UNCLEAR}`;
      setRevoked({ text, canRetry: false });
      return;
    }
    const text =
      describeProblem(error).reason === 'account_blocked'
        ? `Your account can’t be changed right now. ${CONTACT}`
        : 'You can no longer see this. Try again to load it.';
    // A late refusal can't bring Try again back after the account has changed.
    setRevoked((shown) => (shown?.canRetry === false ? shown : { text, canRetry: true }));
  };

  /** Reads it again once after the same errors as the app's other reads, in the same time limit. */
  async function readStatus(signal: AbortSignal): Promise<Reply<unknown>> {
    latestRead.current = signal;
    const read = async () => {
      const reply = await settle(() => onboarding.myProof.query(forAccount, { signal }));
      if ('error' in reply && isLost(reply.error)) revoke(reply.error);
      return reply;
    };
    const reply = await read();
    if (!('error' in reply) || isLost(reply.error)) return reply;
    const { retryable, status } = describeProblem(reply.error);
    if (!retryable || status === 503) return reply;
    await pause(RETRY_MS, signal);
    return signal.aborted ? reply : read();
  }

  /** Shows the result of exactly this read. Returns null if it can't be used. */
  function takeRead(signal: AbortSignal, reply: Reply<unknown> | undefined): Proof | null {
    // A newer read has started, so this status is already old.
    if (latestRead.current !== signal) return null;
    if (reply !== undefined && 'value' in reply && isProof(reply.value)) {
      setData(reply.value);
      setReadProblem(null);
      clearSettled('identity', reply.value.identity);
      clearSettled('contract', reply.value.contract);
      return reply.value;
    }
    setReadProblem(
      reply !== undefined && 'error' in reply
        ? describeProblem(reply.error).message
        : 'We couldn’t load this right now.',
    );
    return null;
  }

  /**
   * Runs one request at a time, then reads the status, all in one time limit.
   * Returns the new status only if both worked. `finish` gets it with the
   * reply, with no wait in between, and returns any problem to show.
   *
   * If time runs out, it frees the buttons and then reads the status once more,
   * with a new limit. The server may still be working on the first action, so
   * repeating it must be safe. Automatic actions keep any problem already shown.
   */
  async function run(
    kind: Kind,
    action: Action,
    request: (signal: AbortSignal) => Promise<unknown>,
    {
      finish,
      isAutomatic = false,
    }: {
      finish?: (reply: unknown, fresh: Proof) => string | null;
      isAutomatic?: boolean;
    } = {},
  ): Promise<Proof | null> {
    const life = lifetime.current?.signal;
    if (working.current !== null || life === undefined || life.aborted) return null;
    const current: Working = { kind, action };
    working.current = current;
    setBusy({ kind, action });
    if (!isAutomatic) setProblem(kind);
    const got: { reply?: Reply<unknown>; signal?: AbortSignal; read?: Reply<unknown> } = {};
    await within(life, async (signal) => {
      const reply = await settle(() => request(signal));
      if ('error' in reply && isLost(reply.error)) {
        current.reply = reply;
        revoke(reply.error);
        return;
      }
      if (signal.aborted) return;
      got.reply = reply;
      current.reply = reply;
      got.signal = signal;
      got.read = await readStatus(signal);
    });
    // The session, account, page or access changed, so this reply isn't ours to use.
    if (life.aborted) return null;
    const { reply } = got;
    const fresh = got.signal === undefined ? null : takeRead(got.signal, got.read);
    working.current = null;
    setBusy(null);
    if (isUnclear({ kind, action, reply })) unclear.current.add(kind);
    // The action or its read ran out of time.
    if (got.read === undefined) void readOnce();
    if (reply !== undefined && 'value' in reply) {
      if (fresh === null) return null;
      if (action !== 'pdf') unclear.current.delete(kind);
      const text = finish?.(reply.value, fresh) ?? null;
      if (text !== null) setProblem(kind, { action, text });
      return fresh;
    }
    if (fresh !== null && isSettled(action, fresh[kind])) return null;
    // With no reply at all, it ran out of time, so the result is unknown.
    const problem = { action, text: failureText(kind, action, reply?.error) };
    if (isAutomatic) setProblems((shown) => ({ ...shown, [kind]: shown[kind] ?? problem }));
    else setProblem(kind, problem);
    return null;
  }

  /** Reads and shows the status with its own time limit. It starts nothing else. */
  async function readOnce(): Promise<Proof | null> {
    const life = lifetime.current?.signal;
    if (life === undefined || life.aborted) return null;
    const got: { signal?: AbortSignal; read?: Reply<unknown> } = {};
    await within(life, async (signal) => {
      got.signal = signal;
      got.read = await readStatus(signal);
    });
    return life.aborted || got.signal === undefined ? null : takeRead(got.signal, got.read);
  }

  /** Only for `finish`, so nothing can change between the checks and this. */
  function follow(reply: unknown): string | null {
    const url = webLink(reply);
    if (url === null) return CANNOT_OPEN;
    try {
      openLink(url);
      return null;
    } catch {
      return CANNOT_OPEN;
    }
  }

  async function open(kind: Kind) {
    focusAfter.current = kind;
    const start = kind === 'identity' ? onboarding.startIdentity : onboarding.startContract;
    await run(kind, 'open', (signal) => start.mutate(forAccount, { signal }), {
      finish: (reply, fresh) => {
        if (!canOpen(kind, fresh)) return CHANGED;
        const operationId = fieldOf(reply, 'operationId');
        if (typeof operationId !== 'string') return CANNOT_OPEN;
        // Another tab may have replaced the work since Start replied.
        return operationId === fresh[kind].operationId ? follow(reply) : CHANGED;
      },
    });
  }

  function check(kind: Kind, isAutomatic = false) {
    const refresh = kind === 'identity' ? onboarding.refreshIdentity : onboarding.refreshContract;
    return run(kind, 'check', (signal) => refresh.mutate(forAccount, { signal }), { isAutomatic });
  }

  async function viewPdf(contractId: string) {
    await run(
      'contract',
      'pdf',
      (signal) => files.viewContractPdf.mutate({ contractId }, { signal }),
      {
        finish: (reply, { contract }) =>
          contract.state === 'current' && contract.signedContractId === contractId
            ? follow(reply)
            : CHANGED,
      },
    );
  }

  /** They may have just come back from the provider, so save any answer it already has. */
  async function checkLive(proof: Proof) {
    const fresh = isLive(proof.identity) ? await check('identity', true) : proof;
    // Even while signing is off, an answer the provider already has can be saved.
    if (fresh !== null && isLive(fresh.contract)) await check('contract', true);
  }

  /** This can find that access was lost, even while an action is in progress. */
  async function refresh({ mustBeNew = false } = {}) {
    if (!mustBeNew && latestRead.current?.aborted === false) return;
    const fresh = await readOnce();
    if (fresh !== null) await checkLive(fresh);
  }

  const begin = () => {
    lifetime.current?.abort();
    lifetime.current = new AbortController();
    // A request that was stopped never turns these off itself.
    const stopped = working.current;
    if (stopped !== null && isUnclear(stopped)) unclear.current.add(stopped.kind);
    working.current = null;
    setBusy(null);
    if (stopped?.action === 'open') {
      const { kind, reply } = stopped;
      const worked = reply !== undefined && 'value' in reply;
      const text = worked ? NOT_OPENED : failureText(kind, 'open', reply?.error);
      setProblem(kind, { action: 'open', text });
    }
    void refresh();
  };
  // React can run this again after its cleanup, such as when the page is hidden.
  // The cleanup must run before anything else can use an old session's reply.
  const onOpen = useEffectEvent(() => {
    if (revoked === null) begin();
  });
  useLayoutEffect(() => {
    onOpen();
    return () => lifetime.current?.abort();
  }, []);

  const onReturn = useEffectEvent(() => void refresh());
  useRefreshOnFocus(() => void refresh());
  useEffect(() => {
    // Back can restore this page exactly as it was, with an old status.
    const listener = (event: PageTransitionEvent) => {
      if (event.persisted) onReturn();
    };
    window.addEventListener('pageshow', listener);
    return () => window.removeEventListener('pageshow', listener);
  }, []);

  const seenAnswers = useRef(savedAnswers);
  const onSavedAnswer = useEffectEvent(() => void refresh({ mustBeNew: true }));
  useEffect(() => {
    if (seenAnswers.current === savedAnswers) return;
    seenAnswers.current = savedAnswers;
    // A read that has already started may not include the answer.
    onSavedAnswer();
  }, [savedAnswers]);

  useLayoutEffect(() => {
    const kind = focusAfter.current;
    if (kind === null || busy !== null) return;
    focusAfter.current = null;
    // Only when the button they used has gone. Otherwise, it still has focus.
    if (document.activeElement === document.body) statusRefs[kind].current?.focus();
  });

  if (data === null) {
    const message = revoked?.text ?? readProblem;
    const retry = () => {
      setRevoked(null);
      setReadProblem(null);
      begin();
    };
    return message !== null ? (
      <ErrorState
        title="Could not load your onboarding"
        message={message}
        // Trying again would ask for the same account, so they must reload.
        onRetry={revoked?.canRetry === false ? undefined : retry}
      />
    ) : (
      <p role="status">Loading your onboarding…</p>
    );
  }

  const hasNothing = ({ state, nextAction }: Proof[Kind]) =>
    state === 'none' && nextAction === 'none';
  const hasProblem = readProblem !== null || kinds.some((kind) => problems[kind] !== undefined);
  if (!hasProblem && kinds.every((kind) => hasNothing(data[kind]))) return null;

  const actionButton = (
    kind: Kind,
    action: Action,
    label: string,
    onClick: () => Promise<unknown>,
    primary = false,
  ) => (
    <Button
      key={label}
      variant={primary ? 'primary' : 'secondary'}
      loading={busy?.kind === kind && busy.action === action}
      aria-disabled={busy !== null || undefined}
      onClick={onClick}
    >
      {label}
    </Button>
  );
  const labels = {
    identity: { start: 'Start identity check', continue: 'Continue identity check' },
    contract: { start: 'Review and sign', continue: 'Continue to agreement' },
  };
  const openOrAsk = (kind: Kind) => {
    if (kind === 'identity' && needsConsent && !consented) {
      setConsentOpen(true);
      return Promise.resolve();
    }
    return open(kind);
  };
  const actionsFor = (kind: Kind, offer: Offer) => [
    ...(offer === 'start' || offer === 'continue'
      ? [actionButton(kind, 'open', labels[kind][offer], () => openOrAsk(kind), true)]
      : []),
    ...(offer === 'details'
      ? [
          <TextLink key="details" href="/profile">
            Complete your details
          </TextLink>,
        ]
      : []),
    ...(isLive(data[kind])
      ? [
          actionButton(kind, 'check', 'Check again', () => {
            focusAfter.current = kind;
            return check(kind);
          }),
        ]
      : []),
  ];
  const identityOffer = offerFor('identity', data);
  const contractOffer = offerFor('contract', data);
  const { state: contractState, signedContractId } = data.contract;
  const pdfActions =
    contractState === 'current' && signedContractId !== null
      ? [actionButton('contract', 'pdf', 'View signed PDF', () => viewPdf(signedContractId))]
      : [];

  const show = (kind: Kind, title: string, text: string, actions: ReactNode[]) => (
    <Card title={title} headingLevel={3}>
      <div className="flex min-w-0 flex-col gap-3">
        <div ref={statusRefs[kind]} tabIndex={-1} role="status">
          {text}
        </div>
        {problems[kind] !== undefined && <p role="alert">{problems[kind].text}</p>}
        {actions.length > 0 && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
    </Card>
  );

  return (
    <section
      aria-labelledby="pipeline-proof-heading"
      className="flex w-full min-w-0 max-w-2xl flex-col gap-5"
    >
      <h2
        id="pipeline-proof-heading"
        className="font-heading text-[1.875rem] leading-tight tracking-[-0.01em]"
      >
        {kinds.length === 2
          ? 'Your identity and agreement'
          : kinds[0] === 'identity'
            ? 'Your identity check'
            : 'Your agreement'}
      </h2>
      {readProblem !== null && (
        <p role="alert">We couldn’t get the latest status. What you see may be out of date.</p>
      )}
      {kinds.includes('identity') &&
        show(
          'identity',
          'Identity check',
          identityText(data.identity, identityOffer, identityMode),
          actionsFor('identity', identityOffer),
        )}
      {consentOpen &&
        needsConsent &&
        (identityOffer === 'start' || identityOffer === 'continue') && (
          <IdentityConsent
            mode={identityMode}
            busy={busy !== null}
            onCancel={() => setConsentOpen(false)}
            onAgree={async () => {
              setConsented(true);
              setConsentOpen(false);
              await open('identity');
            }}
          />
        )}
      {kinds.includes('contract') &&
        show('contract', 'Agreement', contractText(data.contract, contractOffer), [
          ...pdfActions,
          ...actionsFor('contract', contractOffer),
        ])}
    </section>
  );
}

/** Only mentions Continue if it's offered. Both always have Check again. */
function liveText(state: 'open' | 'waiting', name: string, offer: Offer): string {
  const answered = 'If you have already answered, use Check again.';
  if (state === 'open') {
    return offer === 'continue'
      ? `Your ${name} is ready. Continue to open it. ${answered}`
      : `You can’t open your ${name} right now. ${answered}`;
  }
  return offer === 'continue'
    ? `We don’t have your answer yet. If you came back before answering, continue. ${answered}`
    : 'We don’t have your answer yet. Use Check again, or come back later.';
}

/** The time in the viewer's own time zone, with the zone's name. */
function localTime(instant: string): string {
  try {
    return formatDateTime(instant, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  } catch {
    return 'a later date';
  }
}

/** What Stripe Identity collects, said before anyone is sent there (C3). */
const STRIPE_COLLECTS =
  'Stripe, our identity provider (based in the US), will ask for a photo ID and a selfie, and compare the two.';

/**
 * The notice and consent step before the redirect to Stripe Identity (BIO-1, BIO-2).
 * Agreeing is required; declining leaves another route open.
 */
function IdentityConsent({
  mode,
  busy,
  onCancel,
  onAgree,
}: {
  mode: ProviderMode | undefined;
  busy: boolean;
  onCancel: () => void;
  onAgree: () => Promise<void>;
}) {
  const [agreed, setAgreed] = useState(false);
  const [missing, setMissing] = useState(false);
  return (
    <Card title="Before your identity check" headingLevel={3}>
      <div className="flex min-w-0 flex-col gap-3">
        <p>{STRIPE_COLLECTS}</p>
        <ul className="list-disc pl-5">
          <li>
            Matching your selfie to your ID uses your face&rsquo;s features. That is biometric data,
            so we need your clear agreement first.
          </li>
          <li>
            Stripe handles the images and the match. We keep only the result: passed or not, and
            when.
          </li>
          <li>
            Stripe deletes the face data within a year. We ask Stripe to delete the images once the
            check is decided. Our <TextLink href={PRIVACY_URL}>privacy notice (draft)</TextLink> has
            the details.
          </li>
          <li>
            Prefer not to use face matching? {CONTACT} We will confirm your identity another way.
          </li>
        </ul>
        {mode === 'test' && (
          <p className="text-ink-muted">
            Demo: Stripe runs in test mode. Use Stripe&rsquo;s test images, never your real ID.
          </p>
        )}
        <Checkbox
          label="I agree to Stripe checking my photo ID and selfie, including face matching, to confirm my identity."
          checked={agreed}
          required
          error={missing ? 'Tick the box to continue, or choose another way.' : undefined}
          onCheckedChange={(checked) => {
            setAgreed(checked);
            if (checked) setMissing(false);
          }}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            aria-disabled={busy || undefined}
            onClick={() => {
              if (busy) return;
              if (!agreed) {
                setMissing(true);
                return;
              }
              void onAgree();
            }}
          >
            Agree and continue to Stripe
          </Button>
          <Button onClick={onCancel}>Not now</Button>
        </div>
      </div>
    </Card>
  );
}

function identityText(
  { state, expiresAt }: Proof['identity'],
  offer: Offer,
  mode: ProviderMode | undefined,
): string {
  switch (state) {
    case 'current':
      return expiresAt === null
        ? 'Your identity check is done.'
        : `Your identity check is done. It lasts until ${localTime(expiresAt)}.`;
    case 'rejected':
      return `Your identity check did not pass. You can’t start another one yourself. ${CONTACT}`;
    case 'starting':
      return `Your identity check has started, but it isn’t ready yet. ${offer === null ? NOTHING : 'Continue to open it.'}`;
    case 'open':
    case 'waiting':
      return liveText(state, 'identity check', offer);
    case 'expired':
      return `Your identity check has expired. ${offer === null ? NOTHING : 'Start a new one.'}`;
    case 'none':
      return offer === null
        ? NOTHING
        : mode === 'practice'
          ? 'Your turn: complete a practice identity check. Demo only: you don’t provide any documents.'
          : `Your turn: confirm your identity. ${STRIPE_COLLECTS}`;
  }
}

function contractText(view: Proof['contract'], offer: Offer): string {
  const { state, stopped, available, nextAction } = view;
  switch (state) {
    case 'current':
      return 'You have signed your agreement. It covers all your applications.';
    case 'rejected':
      if (stopped === 'text_refused') {
        return `We can’t prepare your agreement. Your details haven’t been changed. ${CONTACT}`;
      }
      return stopped === 'declined'
        ? `You declined the agreement. You can’t start it again yourself. ${CONTACT}`
        : `Your agreement has been stopped. ${CONTACT}`;
    case 'open':
    case 'waiting':
      return available
        ? liveText(state, 'agreement', offer)
        : 'Signing isn’t available right now. If you have already answered, use Check again.';
    case 'starting':
    case 'expired':
    case 'none':
      if (offer === 'details') return 'Add your legal name and country before you sign.';
      if (offer === 'start') return 'Your turn: read your agreement, then sign it.';
      if (offer === 'continue') {
        return 'Your agreement has started, but it isn’t ready yet. Continue to open it.';
      }
      return !available && nextAction === 'start'
        ? 'Signing isn’t available yet. Please come back later.'
        : NOTHING;
  }
}
