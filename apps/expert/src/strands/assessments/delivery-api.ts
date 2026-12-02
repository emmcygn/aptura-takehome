import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { usePrivateApi } from '../../router';
import { TRPCClientError } from '@trpc/client';
import { describeProblem, HttpFailure } from '../../problems';
import { strandPages } from '../../pages';
import type { Gate, RefusalNote, RefusalReason } from './refusal-gate';

type Rpc = ReturnType<typeof usePrivateApi>['rpc'];
type Api = Rpc['assessments']['delivery'];
/** Only the calls the pages make. The four about one attempt have their reply checked. */
export type Delivery = Pick<Api, 'getStart' | 'start' | 'listMine'> & {
  [Name in 'getAttempt' | 'saveAnswers' | 'submit' | 'getResult']: {
    mutate: (
      ...args: Parameters<Api[Name]['mutate']>
    ) => Promise<Awaited<ReturnType<Api[Name]['mutate']>>>;
  };
};
/**
 * Asking for extra time is off (see `extra-time-open.ts`), and the API may not have this route. So
 * its type is written here, and nothing calls it while it is off. Use the API's own type before it
 * is turned on.
 */
export type ExtraTime = {
  request: {
    mutate: (
      input: { assessmentId: string; requestId: string },
      options: { signal: AbortSignal },
    ) => Promise<NonNullable<StartView['assessment']>['extraTime']>;
  };
};
export type StartView = Awaited<ReturnType<Delivery['getStart']['mutate']>>;
export type StartTarget = Parameters<Delivery['getStart']['mutate']>[0]['target'];
export type AttemptView = Awaited<ReturnType<Delivery['getAttempt']['mutate']>>;
export type Progress = AttemptView['progress'];
export type MyAssessments = Awaited<ReturnType<Delivery['listMine']['query']>>;
export type ResultView = Awaited<ReturnType<Delivery['getResult']['mutate']>>;
export type SaveReply = Awaited<ReturnType<Delivery['saveAnswers']['mutate']>>;
export type Content = AttemptView['content'];
export type Item = Content['items'][number];
export type AnswerMap = Progress['answers'];
export type Answer = AnswerMap[string];

/** The server answered about a different attempt. Its message holds nothing from the reply. */
export class WrongAttemptError extends Error {
  constructor() {
    super('The reply was for a different attempt.');
  }
}

/**
 * A reply about an attempt is used only if it is for the one that was asked about. Anything else
 * fails before any page, queue or store sees it. This is a function of its own, so what waits for
 * the reply holds the ID and never the request, which can have answers in it.
 */
function onlyFor<T>(attemptId: string, idIn: (reply: T) => string, sent: Promise<T>): Promise<T> {
  return sent.then((reply) => {
    if (idIn(reply).toLowerCase() !== attemptId.toLowerCase()) throw new WrongAttemptError();
    return reply;
  });
}

const inProgress = (reply: { progress: { attemptId: string } }) => reply.progress.attemptId;
const inAttempt = (reply: { attempt: { attemptId: string } }) => reply.attempt.attemptId;

function checked(api: Api): Delivery {
  return {
    getStart: api.getStart,
    start: api.start,
    listMine: api.listMine,
    getAttempt: {
      mutate: (input, options) =>
        onlyFor(input.attemptId, inProgress, api.getAttempt.mutate(input, options)),
    },
    saveAnswers: {
      mutate: (input, options) =>
        onlyFor(input.attemptId, inAttempt, api.saveAnswers.mutate(input, options)),
    },
    submit: {
      mutate: (input, options) =>
        onlyFor(input.attemptId, inAttempt, api.submit.mutate(input, options)),
    },
    getResult: {
      mutate: (input, options) =>
        onlyFor(input.attemptId, inAttempt, api.getResult.mutate(input, options)),
    },
  };
}

/** The calls this slice makes. Reads that can close an overdue attempt are mutations. */
export function useDelivery() {
  const scope = usePrivateApi();
  return useMemo(() => {
    const rpc = scope.forWrite(() => {});
    // Not a promise that the API has this route (see `ExtraTime`).
    const { extraTime } = rpc.assessments as unknown as { extraTime: ExtraTime };
    return { delivery: checked(rpc.assessments.delivery), extraTime };
  }, [scope]);
}

export function useGo() {
  const navigate = useNavigate();
  return useCallback(
    (path: string, replace = false) => {
      void navigate({ to: path, replace });
    },
    [navigate],
  );
}

export function newRequestId() {
  return crypto.randomUUID();
}

/**
 * An error that sending the same request again cannot fix: the server answered, and said no.
 * A lost connection, a server fault, 408, 429 and a `try_again` conflict are only for now.
 */
export function isFinalError(error: unknown) {
  const problem = describeProblem(error);
  if (problem.uncertain) return false;
  if (problem.status === 408 || problem.status === 429) return false;
  return !(problem.status === 409 && problem.reason === 'try_again');
}

/** A request the shell cut short while it checked the session. It says nothing about the save. */
export function isSessionWait(error: unknown) {
  const cause = error instanceof TRPCClientError ? error.cause : error;
  return cause instanceof DOMException && cause.name === 'AbortError';
}

/** How long the server asked us to wait, if it said so in whole seconds. At most a minute. */
export function retryAfterMs(error: unknown) {
  const cause = error instanceof TRPCClientError ? error.cause : error;
  const seconds = cause instanceof HttpFailure ? cause.retryAfter : undefined;
  if (seconds === undefined || !/^\d{1,8}$/.test(seconds)) return undefined;
  return Math.min(Number(seconds) * 1_000, 60_000);
}

export const errorText = (error: unknown) => describeProblem(error).message;

/** What each refusal says. These are the same words as for any other error with that reason. */
export const reasonText: Readonly<Record<RefusalReason, string>> = {
  signed_out: 'Your session has ended. Please sign in again.',
  wrong_site: 'This action is unavailable in this app.',
  wrong_role: 'This action is unavailable for your account.',
  not_found: 'This page is unavailable.',
  refused: 'Something went wrong. Please try again.',
};

export const noteText: Readonly<Record<RefusalNote, string>> = {
  hand_in_unclear: 'We could not confirm whether your answers were handed in.',
  hand_in_refused: 'Your hand-in request was refused.',
};

export const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Options for one call. It is given up on after `ms`, or when `parent` is aborted. The same
 * request, with the same ID or revision, is then safe to send again.
 */
export function requestOptions(parent?: AbortSignal, ms = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('This took too long.')), ms);
  const follow = () => controller.abort(parent?.reason);
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  if (parent?.aborted) controller.abort(parent.reason);
  else parent?.addEventListener('abort', follow, { once: true });
  return {
    signal: controller.signal,
    /** The call is over. Nothing is left running or listening. */
    done() {
      clearTimeout(timer);
      parent?.removeEventListener('abort', follow);
    },
  };
}

/** Runs a call that may hang. It fails with the timeout rather than waiting for ever. */
export async function withTimeout<T>(
  call: (options: { signal: AbortSignal }) => Promise<T>,
  parent?: AbortSignal,
) {
  const options = requestOptions(parent);
  const outcome = settleOnce<T>();
  options.signal.addEventListener('abort', () => outcome.reject(options.signal.reason), {
    once: true,
  });
  try {
    follow(call({ signal: options.signal }), outcome);
    return await outcome.promise;
  } finally {
    options.done();
  }
}

/*
 * Not `Promise.race`. A call can go unanswered for ever, and whatever waits on it stays in memory.
 * With a race, that is the race's outcome. When the outcome is an abort, its reason's stack can
 * hold the page's closures, and so the page's data. Here the call only reaches `settleOnce`, which
 * lets go of its promise once it has settled. These are functions of their own so that the call's
 * handlers can't reach `withTimeout`'s variables, such as the signal and its reason.
 */
function settleOnce<T>() {
  let link: { resolve: (value: T) => void; reject: (reason: unknown) => void } | null = null;
  const promise = new Promise<T>((resolve, reject) => {
    link = { resolve, reject };
  });
  const take = () => {
    const current = link;
    link = null;
    return current;
  };
  return {
    promise,
    resolve: (value: T) => take()?.resolve(value),
    reject: (reason: unknown) => take()?.reject(reason),
  };
}

function follow<T>(
  call: Promise<T>,
  outcome: { resolve: (value: T) => void; reject: (reason: unknown) => void },
) {
  call.then(outcome.resolve, outcome.reject);
}

export type Sent<T> =
  /** It came back, and nothing has been refused since it was sent. */
  | { status: 'ok'; value: T }
  /** It came back after the page was refused or opened again, or the page cancelled it. Ignore it. */
  | { status: 'stale' }
  /** It was refused. The gate has been told: the page's data is gone. */
  | { status: 'refused' }
  /** It failed in some other way. What the page does about that is its own business. */
  | { status: 'failed'; error: unknown };

/**
 * Sends one request for a page's gate. The gate's epoch is noted when it is sent. Whatever comes
 * back from an older epoch is ignored. A refusal from the same epoch clears the page's data, even
 * if the page has been closed or hidden since: only a late reply from before a newer refusal, or
 * before the page was opened again, is let go. Pages keep their own rules for temporary errors,
 * and for what a late success does.
 *
 * As soon as the gate refuses, opens or closes for good, the caller gets `stale` and stops waiting,
 * so it holds nothing for a reply that cannot be used. The request itself is not cancelled by that.
 *
 * Whatever is waiting for this must not hold a page's data. Call it from a function outside the
 * component that is given only IDs and a page link (see `page-link.ts`). A function inside a
 * component keeps everything that render had for as long as it waits.
 */
export async function sendGuarded<T>(
  guard: Guard,
  call: (options: { signal: AbortSignal }) => Promise<T>,
  // `note` may be a function, called when a refusal arrives, so the words can depend on what is
  // known then and not on what was known when the request was sent.
  options: { note?: RefusalNote | (() => RefusalNote); parent?: AbortSignal } = {},
): Promise<Sent<T>> {
  const { gate } = guard;
  const { epoch } = gate.getSnapshot();
  if (!gate.accepts(epoch)) return { status: 'stale' };
  const changed = whenChanged(gate, epoch);
  try {
    return await Promise.race([changed.promise, settle(guard, epoch, call, options, changed.stop)]);
  } finally {
    changed.stop();
  }
}

/** Settles as `stale` when nothing from this epoch can be used any more. */
function whenChanged(gate: Gate, epoch: number) {
  let stop: () => void = () => undefined;
  const promise = new Promise<{ status: 'stale' }>((resolve) => {
    stop = gate.subscribe(() => {
      if (!gate.accepts(epoch)) resolve({ status: 'stale' });
    });
  });
  return { promise, stop };
}

async function settle<T>(
  guard: Guard,
  epoch: number,
  call: (options: { signal: AbortSignal }) => Promise<T>,
  options: { note?: RefusalNote | (() => RefusalNote); parent?: AbortSignal },
  /** This request's own refusal must be reported as one, and not as something else's. */
  stopWatching: () => void,
): Promise<Sent<T>> {
  try {
    const value = await withTimeout(call, options.parent);
    return guard.gate.accepts(epoch) ? { status: 'ok', value } : { status: 'stale' };
  } catch (error) {
    if (!guard.gate.accepts(epoch) || options.parent?.aborted) return { status: 'stale' };
    const note = typeof options.note === 'function' ? options.note() : options.note;
    stopWatching();
    return guard.refuse(error, note) ? { status: 'refused' } : { status: 'failed', error };
  }
}

/** Cancels when nothing from this epoch can be used any more. Returns how to stop watching. */
export function cancelWhenChanged(gate: Gate, epoch: number, controller: AbortController) {
  return gate.subscribe(() => {
    if (!gate.accepts(epoch)) controller.abort();
  });
}

/** A page's gate, and how to report an error to it. A refusal also empties what is held for it. */
export type Guard = { gate: Gate; refuse: (error: unknown, note?: RefusalNote) => boolean };

const OPEN_GATE = { epoch: 0, refused: false, reason: null, note: null } as const;

const noGuard: Guard = {
  gate: {
    getSnapshot: () => OPEN_GATE,
    subscribe: () => () => undefined,
    accepts: () => true,
    refuse: () => false,
    reopen: () => undefined,
    clearWhenClosed: () => undefined,
  },
  refuse: () => false,
};

/** Errors are kept as the words to show, and never as the error itself. */
export type Loaded<T> =
  | { status: 'loading' }
  | { status: 'error'; message: string; reason?: RefusalReason; note?: RefusalNote }
  /** `refreshError` is set when a later read failed. The data on show is still the last good one. */
  | { status: 'ready'; data: T; refreshError?: string };

const LOADING = { status: 'loading' } as const;

/**
 * Runs a call when the page opens and again on `reload`, and when the page is shown again. Once
 * there is data it is kept: a failed reload never takes the page away. Several of our reads are
 * mutations, because they can close an overdue attempt, so they cannot use a cached query.
 *
 * What it holds belongs to the gate's epoch it was loaded in, and that is checked on every render.
 * After a refusal, or if the gate has been opened again since, it is never shown. Give anything
 * below it that keeps private data `epoch` as its key, so it is made again and never used again.
 */
export function useLoaded<T>(
  load: (signal: AbortSignal) => Promise<T>,
  key: string,
  guard: Guard = noGuard,
) {
  // Read while rendering, not in an effect: effects stop while the shell hides the page, and a
  // refusal in that time must still show, from the first frame the page is visible again.
  const gateState = useSyncExternalStore(guard.gate.subscribe, guard.gate.getSnapshot);
  const [held, setHeld] = useState<{ epoch: number; value: Loaded<T> }>({
    epoch: gateState.epoch,
    value: LOADING,
  });
  const [round, setRound] = useState(0);
  // A load the person asked for: opening the page (`fresh`), or Try again, which counts for the
  // gate state it was clicked in. A refusal that came after the click is newer than the click, so
  // that click cannot open it. Showing the page again, and automatic refreshes, never ask.
  const asked = useRef<'fresh' | { epoch: number } | null>('fresh');
  const latest = useRef(load);
  useEffect(() => {
    latest.current = load;
  });
  /** The epoch that a load was last sent for. */
  const sentFor = useRef<number | null>(null);
  let state: Loaded<T> = held.epoch === gateState.epoch ? held.value : LOADING;
  if (gateState.refused) {
    const reason = gateState.reason ?? 'refused';
    state = {
      status: 'error',
      message: reasonText[reason],
      reason,
      ...(gateState.note ? { note: gateState.note } : {}),
    };
  }
  useEffect(() => {
    const { gate } = guard;
    const now = gate.getSnapshot();
    if (now.refused) {
      const ask = asked.current;
      const allowed = ask === 'fresh' || (ask !== null && ask.epoch === now.epoch);
      if (!allowed) return;
      gate.reopen();
    }
    asked.current = null;
    const { epoch } = gate.getSnapshot();
    // Nothing is asked for a sign-in that has ended: its gates never open.
    if (!gate.accepts(epoch)) return;
    sentFor.current = epoch;
    const controller = new AbortController();
    // A refusal also ends the wait, so nothing is held for a reply that cannot be used.
    const stopWatching = cancelWhenChanged(gate, epoch, controller);
    void withTimeout(({ signal }) => latest.current(signal), controller.signal)
      .then(
        (data) => {
          // A refusal, or a newer request, since this one was sent: its reply is not used.
          if (controller.signal.aborted || !gate.accepts(epoch)) return;
          setHeld({ epoch, value: { status: 'ready', data } });
        },
        (error: unknown) => {
          if (controller.signal.aborted || !gate.accepts(epoch)) return;
          if (guard.refuse(error)) return;
          const message = errorText(error);
          setHeld((previous) =>
            previous.epoch === epoch && previous.value.status === 'ready'
              ? { epoch, value: { ...previous.value, refreshError: message } }
              : { epoch, value: { status: 'error', message } },
          );
        },
      )
      .finally(stopWatching);
    return () => {
      stopWatching();
      controller.abort();
    };
  }, [key, round, guard]);
  // Runs after the effect above. Take data from an older epoch out of state as well. If something
  // else opened the gate again, this page has nothing to show, so it loads again by itself.
  useEffect(() => {
    const { epoch, refused } = gateState;
    setHeld((previous) => (previous.epoch === epoch ? previous : { epoch, value: LOADING }));
    if (!refused && sentFor.current !== epoch) setRound((value) => value + 1);
  }, [gateState]);
  /** The person asked: Try again. It may open a refused page, if nothing newer refused it. */
  const reload = useCallback(() => {
    const { epoch, refused } = guard.gate.getSnapshot();
    asked.current = { epoch };
    // After a refusal nothing that was on the page is kept, whatever the new load does.
    setHeld((previous) =>
      previous.epoch === epoch && previous.value.status === 'ready' && !refused
        ? previous
        : { epoch, value: LOADING },
    );
    setRound((value) => value + 1);
  }, [guard]);
  /** The page asked itself. It never opens a refused page. */
  const refresh = useCallback(() => setRound((value) => value + 1), []);
  const replace = useCallback(
    (data: T) =>
      setHeld({ epoch: guard.gate.getSnapshot().epoch, value: { status: 'ready', data } }),
    [guard],
  );
  return {
    state,
    /** True while access is refused. This comes before anything else a page could show. */
    refused: gateState.refused,
    epoch: gateState.epoch,
    reload,
    refresh,
    replace,
  };
}

/** The attempt has ended for good. `open` can still end, and `access_ended` can change back. */
export const isPermanent = (state: Progress['state']) =>
  state !== 'open' && state !== 'access_ended';

const hasPage = (path: string) => strandPages.some((page) => page.path === path);

/** The application page, if there is one for a single application. */
export const applicationPath = (id: string | null) =>
  id !== null && hasPage('/applications/$id') ? `/applications/${id}` : '/applications';
export const opportunitiesPath = () => (hasPage('/opportunities') ? '/opportunities' : null);

export const attemptPath = (id: string) => `/assessments/${id}`;
export const reviewPath = (id: string) => `/assessments/${id}/review`;
export const resultPath = (id: string) => `/assessments/${id}/result`;
