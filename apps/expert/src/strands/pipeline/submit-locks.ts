import { type QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { describeProblem } from '../../problems';

/**
 * Reasons that prove this attempt did not commit, one short list for each action. A reply counts
 * as a definite refusal only if it is clearly a tRPC error for that exact procedure, its status
 * is not 408, `describeProblem` does not call it uncertain, and its reason is on the list for
 * that action. Any other reply is uncertain. This does not prove who sent the reply.
 *
 * Each request here is for one procedure (`trpc.ts` uses `httpLink`, not a batch link), so its
 * error cannot belong to another call. `problems.ts` gives a batched body no reason or format.
 *
 * The lists also leave out every reason that `server.ts` sends in a flat error: `bad_request`,
 * `request_too_large`, `origin_not_allowed`, `unsupported_body`, `invalid_request`,
 * `internal_error` and `not_found`.
 *
 * Why each reason proves this attempt did not commit (API files, read, not run):
 * - `invalid_input`: only a failed input schema gives this for these actions, before the handler
 *   runs (`errors.ts:184-196`). A schema error inside the handler becomes `internal_error`.
 * - `signed_out`, `wrong_role`, `wrong_site`: thrown by the procedure middleware before the
 *   handler (`trpc.ts:43-88`).
 * - `rate_limited`: `consumeRateLimit` runs before the transaction (`experts/details.ts`,
 *   `experts/router.ts`, `run` in `applications/submission.ts`).
 * - The others are thrown inside the one transaction, so all of it is undone, even after its
 *   first write. `stale_state` can come after one (`advance.ts:80,92`). A retry starts only after
 *   Postgres has undone the try before it (`core/transaction.ts`).
 * - Submit `already_applied` is special: see `isAlreadyApplied`. It is not a refusal that
 *   unlocks, because it only shows that an earlier Submit reached the server.
 *
 * Not on any list, so uncertain: `request_timeout`, `try_again`, `database_unavailable`,
 * `internal_error`, `expert_erased`, `application_cv_busy`, `details_incomplete`, `not_found` and
 * every other flat reason. Proof that a duplicate request cannot commit later is still
 * outstanding for real data.
 */
const BEFORE_THE_ACTION = [
  'invalid_input',
  'signed_out',
  'wrong_role',
  'wrong_site',
  'rate_limited',
] as const;
export type Refusals = { readonly path: string; readonly reasons: readonly string[] };
export const SAVE_REFUSALS: Refusals = {
  path: 'experts.saveMyDetails',
  reasons: [...BEFORE_THE_ACTION, 'account_blocked'],
};
/** Thrown by `experts.attachCv`. It returns its other refusals, and writes nothing for them. */
export const ATTACH_REFUSALS: Refusals = {
  path: 'experts.attachCv',
  reasons: BEFORE_THE_ACTION,
};
export const SUBMIT_REFUSALS: Refusals = {
  path: 'applications.submit',
  reasons: [
    ...BEFORE_THE_ACTION,
    'job_closed',
    'job_paused',
    'job_changed',
    'steps_unfinished',
    'details_changed',
    'stale_state',
    'account_blocked',
  ],
};
/**
 * The API says this when the application is not a draft now. It only lets the page read the
 * status before it says anything. It settles no Withdraw.
 */
export const WITHDRAW_STALE: Refusals = {
  path: 'applications.withdraw',
  reasons: ['stale_state'],
};

export function isDefiniteRefusal(error: unknown, { path, reasons }: Refusals): boolean {
  const failure = describeProblem(error);
  return (
    failure.format === 'trpc' &&
    failure.path === path &&
    failure.reason !== undefined &&
    reasons.includes(failure.reason) &&
    failure.status !== 408 &&
    !failure.uncertain
  );
}

/** Needs the same proof as a refusal, though it never unlocks anything by itself. */
export const isAlreadyApplied = (error: unknown): boolean =>
  isDefiniteRefusal(error, { path: SUBMIT_REFUSALS.path, reasons: ['already_applied'] });

/** The expert can no longer see private data, so none of it may stay on the page. */
export const LOST_ACCESS: readonly (number | undefined)[] = [401, 403, 404, 410];

/**
 * Markers that stop changes to shared details and CV data while a Submit may use them. They are
 * yes/no facts with an application ID and a random attempt ID, never private values. They sit
 * in this sign-in's query client: `trpc.ts` makes one per scope and `session.ts` disposes and
 * clears it for a new sign-in or account, and every key names the account. They are kept for
 * the whole sign-in (`gcTime`), and are never put in browser storage, a URL, a log or a
 * module variable. A full page reload forgets them, so they are not complete protection.
 *
 * The keys do not start with any key that the pages remove when access is lost.
 */

/**
 * `sending`: the page has started Submit and the request has not left yet.
 * `sent`: the request left, and the page is still waiting for its answer.
 * `uncertain`: the request left, and it ended with no definite answer.
 * `confirming`: Submit worked or said `already_applied`, and the read after it is still running.
 * `settling`: the same, but that read ended without showing the result.
 * In every phase after `sending`, only a definite refusal or a completed read that shows the
 * application is no longer a draft may release the locks.
 */
export type SubmitPhase = 'sending' | 'sent' | 'uncertain' | 'confirming' | 'settling';
export type SubmitMarker = { phase: SubmitPhase; attempt: string };

const markerPrefix = (accountId: string) => ['pipeline', 'submit-sent', accountId] as const;
const markerKey = (accountId: string, applicationId: string) =>
  [...markerPrefix(accountId), applicationId] as const;
const writesKey = (accountId: string) => ['pipeline', 'shared-writes', accountId] as const;

function keep(cache: QueryClient, key: readonly unknown[], value: unknown) {
  cache.setQueryDefaults(key, { gcTime: Infinity });
  cache.setQueryData(key, value);
}

export function newAttempt(): string {
  return crypto.randomUUID();
}

export function getSubmitMarker(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
): SubmitMarker | undefined {
  const value = cache.getQueryData(markerKey(accountId, applicationId));
  return typeof value === 'object' && value !== null && 'phase' in value && 'attempt' in value
    ? (value as SubmitMarker)
    : undefined;
}

export function setSubmitMarker(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
  marker: SubmitMarker,
) {
  keep(cache, markerKey(accountId, applicationId), marker);
}

/**
 * Changes the phase, but only while the marker still belongs to this attempt. A late answer must
 * not bring back a marker that a completed read has cleared, or change a newer one.
 */
export function moveSubmitMarker(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
  marker: SubmitMarker,
) {
  if (getSubmitMarker(cache, accountId, applicationId)?.attempt !== marker.attempt) return;
  setSubmitMarker(cache, accountId, applicationId, marker);
}

/**
 * Removes the marker, but only if it still belongs to this attempt. An older request must not
 * change a newer marker. Without an attempt it removes any marker (a completed read, or a
 * different tab's result, shows the application is not a draft).
 */
export function clearSubmitMarker(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
  attempt?: string,
) {
  const current = getSubmitMarker(cache, accountId, applicationId);
  if (current === undefined) return;
  if (attempt !== undefined && current.attempt !== attempt) return;
  cache.removeQueries({ queryKey: markerKey(accountId, applicationId), exact: true });
}

/** True while any application of this account has a Submit that is not settled. */
export function anySubmitMarker(cache: QueryClient, accountId: string): boolean {
  return cache
    .getQueriesData({ queryKey: markerPrefix(accountId) })
    .some(([, value]) => value !== undefined);
}

/** True while a details save or a CV upload or attach is running on any page. */
export function sharedWritesRunning(cache: QueryClient, accountId: string): boolean {
  const count = cache.getQueryData(writesKey(accountId));
  return typeof count === 'number' && count > 0;
}

/** Records a details save or a CV upload. Call the result when it has ended. */
export function beginSharedWrite(cache: QueryClient, accountId: string): () => void {
  const count = cache.getQueryData(writesKey(accountId));
  keep(cache, writesKey(accountId), (typeof count === 'number' ? count : 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const now = cache.getQueryData(writesKey(accountId));
    keep(cache, writesKey(accountId), Math.max(0, (typeof now === 'number' ? now : 0) - 1));
  };
}

/**
 * One CV file whose attach may still reach the server. Like the Submit marker it lives in this
 * sign-in's query client under the account, and a full reload or a new sign-in forgets it. It
 * holds the file ID and random attempt IDs, never the file's name or contents. Nothing for
 * Submit clears it, and it never clears anything for Submit.
 *
 * Why it can be cleared for this file only (`experts/cv-service.ts`, read, not run): the server
 * locks the expert and keeps every file they have ever attached. Once this file has been
 * attached, a late request for it either changes nothing or gets `cv_older_file`. Another file
 * says nothing about this one, which could still be attached for the first time and replace it.
 *
 * Every attempt stays until it was not sent or got its own definite refusal, so a refusal never
 * settles another attempt. `running` is for the attempts that have no answer yet.
 */
export type CvAttach = {
  readonly fileId: string;
  readonly attempts: readonly string[];
  readonly running: readonly string[];
};

const attachKey = (accountId: string) => ['pipeline', 'cv-attach', accountId] as const;

export function getCvAttach(cache: QueryClient, accountId: string): CvAttach | undefined {
  return cache.getQueryData<CvAttach>(attachKey(accountId));
}

const forgetCvAttach = (cache: QueryClient, accountId: string) =>
  cache.removeQueries({ queryKey: attachKey(accountId), exact: true });

const keepCvAttach = (cache: QueryClient, accountId: string, value: CvAttach) => {
  cache.setQueryDefaults(attachKey(accountId), { gcTime: Infinity, structuralSharing: false });
  cache.setQueryData(attachKey(accountId), value);
};

/**
 * Records an attach before it can be sent. It gives the attempt's ID, or null when this must not
 * start: another file is not settled, or an attach of this file is still running.
 */
export function beginCvAttach(
  cache: QueryClient,
  accountId: string,
  fileId: string,
): string | null {
  const current = getCvAttach(cache, accountId);
  if (current !== undefined && (current.fileId !== fileId || current.running.length > 0)) {
    return null;
  }
  const attempt = newAttempt();
  keepCvAttach(cache, accountId, {
    fileId,
    attempts: [...(current?.attempts ?? []), attempt],
    running: [attempt],
  });
  return attempt;
}

/**
 * Records how one attach ended.
 * - `attached`: the server said this file is attached, or was before (`cv_older_file`).
 * - `refused`: it was not sent, or it got its own definite refusal. Only this attempt goes.
 * - `uncertain`: anything else. The attempt stays.
 */
export function endCvAttach(
  cache: QueryClient,
  accountId: string,
  { fileId, attempt }: { fileId: string; attempt: string },
  result: 'attached' | 'refused' | 'uncertain',
) {
  const current = getCvAttach(cache, accountId);
  if (current?.fileId !== fileId) return;
  if (result === 'attached') {
    forgetCvAttach(cache, accountId);
    return;
  }
  // An attempt we do not know cannot settle anything.
  if (!current.attempts.includes(attempt)) return;
  const others = (ids: readonly string[]) => ids.filter((id) => id !== attempt);
  const attempts = result === 'refused' ? others(current.attempts) : current.attempts;
  if (attempts.length === 0) forgetCvAttach(cache, accountId);
  else keepCvAttach(cache, accountId, { fileId, attempts, running: others(current.running) });
}

/**
 * Reads the expert's current CV. It clears the marker only if the read shows exactly that file.
 * `read` must ask the server now, not use the cache. A read counts only if no attach was running
 * when it started, and none started or ended before it finished. It gives true if it cleared it.
 */
export async function settleCvAttach(
  cache: QueryClient,
  accountId: string,
  read: () => Promise<string | null>,
): Promise<boolean> {
  const before = getCvAttach(cache, accountId);
  if (before === undefined || before.running.length > 0) return false;
  const currentFileId = await read();
  if (getCvAttach(cache, accountId) !== before || currentFileId !== before.fileId) return false;
  forgetCvAttach(cache, accountId);
  return true;
}

/**
 * Every Withdraw that was sent, or may still be, for one application. A sent one can still run
 * after its reply is slow or lost. The API only withdraws a draft, so it cannot undo a Submit
 * that finished first, from any tab. This marker also stops this page offering both at once. It
 * holds random attempt IDs and their state only, and lasts for this sign-in in this tab, like
 * the Submit marker.
 *
 * Only an attempt that was never sent is removed. No reply and no status clears the others: no
 * Withdraw refusal has been approved as proof, and the server's final status already stops a
 * withdrawn application. The same application cannot be used again after it is withdrawn
 * (`withdrawn` is final, there is one application for each expert and job, and
 * `startApplication` says `already_applied`).
 */
export type WithdrawMarker = {
  readonly attempts: readonly string[];
  readonly running: readonly string[];
  /** The API said that this application was withdrawn. It clears nothing. */
  readonly worked: boolean;
};

const withdrawKey = (accountId: string, applicationId: string) =>
  ['pipeline', 'withdraw-sent', accountId, applicationId] as const;

export function getWithdraw(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
): WithdrawMarker | undefined {
  return cache.getQueryData<WithdrawMarker>(withdrawKey(accountId, applicationId));
}

function keepWithdraw(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
  value: WithdrawMarker,
) {
  keep(cache, withdrawKey(accountId, applicationId), value);
}

/**
 * Records a Withdraw before it can be sent. It gives null when it must not start, because a
 * Submit for this application is not settled, or another Withdraw of it is still running.
 */
export function beginWithdraw(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
): string | null {
  const current = getWithdraw(cache, accountId, applicationId);
  if (
    getSubmitMarker(cache, accountId, applicationId) !== undefined ||
    (current !== undefined && current.running.length > 0)
  ) {
    return null;
  }
  const attempt = newAttempt();
  keepWithdraw(cache, accountId, applicationId, {
    attempts: [...(current?.attempts ?? []), attempt],
    running: [attempt],
    worked: current?.worked ?? false,
  });
  return attempt;
}

/** Records how one Withdraw ended. Only `not_sent` removes it, and only that attempt. */
export function endWithdraw(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
  attempt: string,
  result: 'not_sent' | 'worked' | 'uncertain',
) {
  const current = getWithdraw(cache, accountId, applicationId);
  if (current === undefined || !current.attempts.includes(attempt)) return;
  const others = (ids: readonly string[]) => ids.filter((id) => id !== attempt);
  const attempts = result === 'not_sent' ? others(current.attempts) : current.attempts;
  if (attempts.length === 0) {
    cache.removeQueries({ queryKey: withdrawKey(accountId, applicationId), exact: true });
    return;
  }
  keepWithdraw(cache, accountId, applicationId, {
    attempts,
    running: others(current.running),
    worked: current.worked || result === 'worked',
  });
}

/**
 * Records a Submit before its first wait, so it is safe against a second click and a Withdraw
 * at the same moment. It gives null when Submit must not start.
 */
export function beginSubmit(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
): string | null {
  if (
    getSubmitMarker(cache, accountId, applicationId) !== undefined ||
    getWithdraw(cache, accountId, applicationId) !== undefined ||
    getCvAttach(cache, accountId) !== undefined ||
    sharedWritesRunning(cache, accountId)
  ) {
    return null;
  }
  const attempt = newAttempt();
  setSubmitMarker(cache, accountId, applicationId, { phase: 'sending', attempt });
  return attempt;
}

function useCacheValue<T>(cache: QueryClient, read: (cache: QueryClient) => T): T {
  return useSyncExternalStore(
    (notify) => cache.getQueryCache().subscribe(notify),
    () => read(cache),
  );
}

/** The CV attach that is not settled, or undefined. Pages that are open update at once. */
export function useCvAttach(cache: QueryClient, accountId: string): CvAttach | undefined {
  return useCacheValue(cache, (client) => getCvAttach(client, accountId));
}

/** This application's Withdraws, or undefined. Pages that are open update at once. */
export function useWithdraw(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
): WithdrawMarker | undefined {
  return useCacheValue(cache, (client) => getWithdraw(client, accountId, applicationId));
}

/** True while any Submit of this account is not settled. Pages that are open update at once. */
export function useAccountSubmitLock(cache: QueryClient, accountId: string): boolean {
  return useCacheValue(cache, (client) => anySubmitMarker(client, accountId));
}

/** True while a details save or CV upload is running on any page. */
export function useSharedWrites(cache: QueryClient, accountId: string): boolean {
  return useCacheValue(cache, (client) => sharedWritesRunning(client, accountId));
}

/** This application's Submit phase, or undefined when none is unsettled. */
export function useSubmitPhase(
  cache: QueryClient,
  accountId: string,
  applicationId: string,
): SubmitPhase | undefined {
  return useCacheValue(cache, (client) => getSubmitMarker(client, accountId, applicationId)?.phase);
}
