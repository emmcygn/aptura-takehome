import { addAbortListener } from 'node:events';
import type { Env } from '@aptura/config';
import {
  agreementAddenda,
  applications,
  applicationSteps,
  contracts,
  contractTemplates,
  contractTemplateVersions,
  expertProfiles,
  files,
  identityVerifications,
  jobs,
  jobSteps,
  lockExpertsForPersonalData,
  lockUserRows,
  offers,
  projects,
  providerOperations,
  users,
  type Db,
  type ProviderOperation,
  type ProviderOperationKind,
  type ProviderOperationState,
  type Tx,
} from '@aptura/db';
import type { Ports } from '@aptura/ports';
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import type { ApplicationLifecycle } from '../../contracts/application-lifecycle.js';
import type { ReadOfferTerms } from '../../contracts/provider-work.js';
import { AppError } from '../../core/errors/app-error.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { enqueueInTx } from '../../core/jobs/outbox.js';
import { MSA_TEMPLATE_KEY, readLatestOperation, readProof } from '../../core/pipeline/proof.js';
import type { RecoveryFence } from '../../core/recovery/fence.js';
import { isTemporaryConflict, retryableTransaction } from '../../core/transaction.js';
import type { Seams } from '../../seams.js';
import { events } from './events.js';
import { readOfferTermsForContract } from './offers.js';

/*
 * What identity checks and contracts share. Every change follows the same
 * steps: save the work and commit, call the provider, then lock everything,
 * check it again and save the answer. Providers are never called in a
 * transaction, and what the browser sends never decides a result.
 */

/** One call, including reading its files. Leaves time to save within a recovery pass. */
const PROVIDER_TIMEOUT_MS = 10_000;

/** Runs short, database-only work in one transaction. */
export type Write = <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;

export interface ProviderDeps {
  db: Db;
  env: Pick<Env, 'EXPERT_APP_URL' | 'IDENTITY_PROVIDER' | 'ESIGN_PROVIDER'>;
  ports: Pick<Ports, 'identity' | 'esign' | 'blob'>;
  lifecycle: ApplicationLifecycle;
  /** Null until it is connected. Without it, contracts can't be started or signed. */
  readOfferTerms: ReadOfferTerms | null;
  signal: AbortSignal;
  write: Write;
}

/**
 * Reads each accepted offer's terms and the exact text saved when it was
 * accepted. The signed agreement doesn't use that text. `msa.ts` writes the
 * terms again, without the project or required tests.
 *
 * ONLY for made-up data, and not reviewed. Each application has at most one
 * offer, but an expert can accept offers on other applications before, during
 * or after signing, and those cases still need race tests. Keep `termsChanged`
 * and `cancelProviderWork` off. See `docs/known-issues-onboarding.md`.
 */
export function connectedOfferTerms(_seams: Seams): ReadOfferTerms | null {
  return readOfferTermsForContract;
}

/** Who started the work: the expert, or null for the recovery sweep. */
export type ProviderActor = { id: string; role: 'expert' } | null;

export function requestDeps(ctx: Context, readOfferTerms: ReadOfferTerms | null): ProviderDeps {
  return {
    db: ctx.db,
    env: ctx.env,
    ports: ctx.ports,
    lifecycle: ctx.seams.applicationLifecycle,
    readOfferTerms,
    signal: ctx.deadline ?? new AbortController().signal,
    write: retryingWrite(ctx.db),
  };
}

export const notFound = () =>
  new AppError({ code: 'NOT_FOUND', reason: 'not_found', message: 'This does not exist.' });

export const staleState = (message = 'This has changed. Reload the page and try again.') =>
  new AppError({ code: 'CONFLICT', reason: 'stale_state', message });

export const providerUnavailable = (cause?: unknown) =>
  new AppError({
    code: 'SERVICE_UNAVAILABLE',
    reason: 'provider_unavailable',
    message: 'This is temporarily unavailable. Please try again.',
    cause,
  });

const accountBlocked = () =>
  new AppError({
    code: 'FORBIDDEN',
    reason: 'account_blocked',
    message:
      'Your account cannot be changed right now. experts@aptura.example is a demo placeholder and is not monitored.',
  });

/** Links read before locking changed before they were locked. Run everything again. */
class LinksChangedError extends Error {
  constructor() {
    super('Application links changed while waiting for a lock');
    this.name = 'LinksChangedError';
  }
}

async function retryLinkChanges<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof LinksChangedError)) throw error;
      if (attempt === 3) throw staleState();
    }
  }
}

const MAX_WRITE_TRIES = 3;

/**
 * Runs the whole transaction at most 3 times in total, whatever mix of
 * deadlocks, serialization failures and link changes made it try again. Don't
 * wrap `retryableTransaction` around this, or its tries multiply.
 */
export function retryingWrite(db: Db): Write {
  const run: Write = async (work) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await db.transaction(work, { isolationLevel: 'read committed' });
      } catch (error) {
        const linksChanged = error instanceof LinksChangedError;
        if (!linksChanged && !isTemporaryConflict(error)) throw error;
        if (attempt === MAX_WRITE_TRIES) throw linksChanged ? staleState() : error;
        // Wait a random time, so two transactions do not collide again in step.
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 50 * attempt));
      }
    }
  };
  return (work) => run(work).catch(rethrowDatabaseError);
}

/** For recovery. Every try also checks that this worker still holds the sweep's lease. */
export function fencedWrite(fence: RecoveryFence): Write {
  return (work) => retryLinkChanges(() => fence.write(work));
}

/** Never lets a provider's own error out. A late answer is ignored, and is safe to ask for again. */
export async function callProvider<T>(
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs = PROVIDER_TIMEOUT_MS,
): Promise<T> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let listener: Disposable | undefined;
  try {
    limit.throwIfAborted();
    return await Promise.race([
      new Promise<never>((_resolve, reject) => {
        listener = addAbortListener(limit, () => reject(new Error('Provider call stopped')));
      }),
      work(limit),
    ]);
  } catch (error) {
    throw providerUnavailable(error);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export function isLive(state: ProviderOperationState): boolean {
  return state === 'creating' || state === 'open' || state === 'waiting';
}

/** Work must finish with the provider it started with. */
export function checkProvider(deps: ProviderDeps, operation: ProviderOperation): void {
  const configured =
    operation.kind === 'identity' ? deps.env.IDENTITY_PROVIDER : deps.env.ESIGN_PROVIDER;
  if (operation.provider !== configured) throw providerUnavailable();
}

/** Milliseconds, so the same moment can be saved and used to work out an expiry. */
export async function databaseNow(tx: Tx): Promise<Date> {
  const [row] = await tx.execute<{ now: string }>(
    sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
  );
  if (row === undefined) throw new Error('The database clock is unavailable');
  return new Date(row.now);
}

/**
 * Takes every lock this module needs, in the documented order, before any
 * write or result is read. Returns the expert's applications in onboarding.
 *
 * New proof can open a project test. The first lock below makes a reconcile
 * job for that test wait, or makes this wait for the job. Without it, the job
 * could skip the step while this reads the result from before the job.
 */
export async function lockExpertWork(
  tx: Tx,
  lifecycle: ApplicationLifecycle,
  { expertId, opsId }: { expertId: string; opsId?: string },
): Promise<readonly string[]> {
  await lockExpertsForPersonalData(tx, [expertId], [], opsId === undefined ? [] : [opsId]);

  const onboarding = await lifecycle.listOnboarding(tx, expertId);
  const ids = onboarding.map(({ id }) => id);
  const projectIds = onboarding.flatMap(({ projectId }) => (projectId === null ? [] : [projectId]));
  if (projectIds.length > 0) {
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(inArray(projects.id, projectIds))
      .orderBy(asc(projects.id))
      .for('share');
  }
  if (ids.length > 0) {
    const jobIds = tx
      .select({ id: applications.jobId })
      .from(applications)
      .where(inArray(applications.id, ids));
    await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(inArray(jobs.id, jobIds))
      .orderBy(asc(jobs.id))
      .for('share');
  }
  // A new contract refers to these. Nothing takes a lock that conflicts with this
  // one, so taking it before the lifecycle's assessment locks can't deadlock.
  const msa = eq(contractTemplates.key, MSA_TEMPLATE_KEY);
  await tx.select({ id: contractTemplates.id }).from(contractTemplates).where(msa).for('key share');
  await tx
    .select({ id: contractTemplateVersions.id })
    .from(contractTemplateVersions)
    .innerJoin(contractTemplates, eq(contractTemplates.id, contractTemplateVersions.templateId))
    .where(msa)
    .orderBy(asc(contractTemplateVersions.id))
    .for('key share', { of: contractTemplateVersions });
  await lifecycle.lock(tx, expertId, ids);
  const current = await lifecycle.listOnboarding(tx, expertId);
  if (
    current.length !== onboarding.length ||
    current.some(
      ({ id, projectId }, index) =>
        id !== onboarding[index]?.id || projectId !== onboarding[index].projectId,
    )
  ) {
    throw new LinksChangedError();
  }
  await tx
    .select({ id: expertProfiles.userId })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId))
    .for('key share');
  const ownApplications = tx
    .select({ id: applications.id })
    .from(applications)
    .where(eq(applications.expertId, expertId));
  await tx
    .select({ id: offers.id })
    .from(offers)
    .where(and(inArray(offers.applicationId, ownApplications), eq(offers.status, 'accepted')))
    .orderBy(asc(offers.id))
    .for('key share');
  await lockProviderRows(tx, expertId);
  return ids;
}

/** The expert's agreements, then identity checks, then operations. */
export async function lockProviderRows(tx: Tx, expertId: string): Promise<void> {
  const msa = tx
    .select({ id: contractTemplates.id })
    .from(contractTemplates)
    .where(eq(contractTemplates.key, MSA_TEMPLATE_KEY));
  await tx
    .select({ id: contracts.id })
    .from(contracts)
    .where(and(eq(contracts.expertId, expertId), inArray(contracts.templateId, msa)))
    .orderBy(asc(contracts.id))
    .for('no key update');
  await tx
    .select({ id: identityVerifications.id })
    .from(identityVerifications)
    .where(eq(identityVerifications.expertId, expertId))
    .orderBy(asc(identityVerifications.id))
    .for('no key update');
  await tx
    .select({ id: providerOperations.id })
    .from(providerOperations)
    .where(eq(providerOperations.expertId, expertId))
    .orderBy(asc(providerOperations.id))
    .for('no key update');
}

export async function advanceAll(
  tx: Tx,
  lifecycle: ApplicationLifecycle,
  expertId: string,
  applicationIds: readonly string[],
): Promise<void> {
  for (const applicationId of applicationIds) {
    await lifecycle.advance(tx, { expertId, applicationId });
  }
}

/** The fake provider's `lockActiveExpert` uses the same rule, so change them together. */
async function isAccountAllowed(tx: Db | Tx, expertId: string): Promise<boolean> {
  const [account] = await tx
    .select({ status: users.status, pool: expertProfiles.poolStatus })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(eq(users.id, expertId));
  return account?.status === 'active' && account.pool !== 'blocked';
}

/** For a write, hold the expert's user row. For a read, use the read's own snapshot. */
export async function checkAccount(tx: Tx, expertId: string): Promise<void> {
  if (!(await isAccountAllowed(tx, expertId))) throw accountBlocked();
}

type StartAccess = 'allowed' | 'done' | 'rejected' | 'locked';

/**
 * Whether the expert can start this kind of work. In onboarding, its step must
 * be open. A job without that step still needs the proof, so it counts as open.
 * Once ready or staffed, they can replace proof that is missing or has expired.
 */
export async function readStartAccess(
  tx: Db | Tx,
  expertId: string,
  kind: ProviderOperationKind,
): Promise<StartAccess> {
  if ((await readProof(tx, expertId, kind)) !== null) return 'done';
  const latest = await readLatestOperation(tx, expertId, kind);
  if (latest?.state === 'rejected' && latest.reopenedAt === null) return 'rejected';
  // Identity is a self-serve setup step. It does not require an offer or application.
  if (kind === 'identity') return 'allowed';
  const open = await tx
    .select({ id: applications.id, status: applications.status })
    .from(applications)
    .where(
      and(
        eq(applications.expertId, expertId),
        inArray(applications.status, ['onboarding', 'ready', 'staffed']),
      ),
    );
  const steps = await readKindSteps(
    tx,
    kind,
    open.map(({ id }) => id),
  );
  const canStart = open.some(({ id, status }) => {
    if (status !== 'onboarding') return true;
    const own = steps.filter(({ applicationId }) => applicationId === id);
    return own.length === 0 || own.some((step) => step.status !== 'locked');
  });
  return canStart ? 'allowed' : 'locked';
}

async function readKindSteps(
  tx: Db | Tx,
  kind: ProviderOperationKind,
  applicationIds: readonly string[],
) {
  if (applicationIds.length === 0) return [];
  return tx
    .select({
      applicationId: applicationSteps.applicationId,
      status: applicationSteps.status,
    })
    .from(applicationSteps)
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .where(and(inArray(applicationSteps.applicationId, applicationIds), eq(jobSteps.kind, kind)));
}

/** Why the expert cannot start, or null if they can. */
export function startRefusal(access: StartAccess): AppError | null {
  switch (access) {
    case 'allowed':
      return null;
    case 'done':
      return new AppError({
        code: 'PRECONDITION_FAILED',
        reason: 'step_done',
        message: 'You have already completed this.',
      });
    case 'rejected':
      return new AppError({
        code: 'PRECONDITION_FAILED',
        reason: 'step_locked',
        message:
          'You can’t start this again. experts@aptura.example is a demo placeholder and is not monitored.',
      });
    case 'locked':
      return new AppError({
        code: 'PRECONDITION_FAILED',
        reason: 'step_locked',
        message: 'This step is not open yet.',
      });
  }
}

export function readLiveOperation(
  tx: Db | Tx,
  expertId: string,
  kind: ProviderOperationKind,
): Promise<ProviderOperation | null> {
  // At most one operation of each kind is live, and it is always the newest.
  return readLatestOperation(tx, expertId, kind).then((latest) =>
    latest !== null && isLive(latest.state) ? latest : null,
  );
}

/**
 * The expert's live work, read once their account is allowed to continue it.
 * Call this before the first provider call. It commits before that call, so the
 * account can still change during it. Check everything again before saving.
 */
export function readAllowedLiveOperation(
  deps: Pick<ProviderDeps, 'write'>,
  expertId: string,
  kind: ProviderOperationKind,
): Promise<ProviderOperation | null> {
  return deps.write(async (tx) => {
    await lockExpertsForPersonalData(tx, [expertId]);
    await checkAccount(tx, expertId);
    return readLiveOperation(tx, expertId, kind);
  });
}

export async function readOperation(
  tx: Db | Tx,
  operationId: string,
): Promise<ProviderOperation | null> {
  const [operation] = await tx
    .select()
    .from(providerOperations)
    .where(eq(providerOperations.id, operationId));
  return operation ?? null;
}

export async function endOperation(
  tx: Tx,
  operationId: string,
  state: 'approved' | 'rejected' | 'cancelled',
): Promise<void> {
  await tx
    .update(providerOperations)
    .set({ state, url: null, endedAt: sql`clock_timestamp()` })
    .where(eq(providerOperations.id, operationId));
}

/**
 * Only for erasure. One update ends live work and clears every link and
 * private reason. Returns all of the expert's operations, including finished
 * ones, because the provider can still hold data for them.
 */
export function endOperationsForErasure(tx: Tx, expertId: string): Promise<ProviderOperation[]> {
  return tx
    .update(providerOperations)
    .set({
      state: sql`CASE WHEN ${providerOperations.endedAt} IS NULL
        THEN 'cancelled' ELSE ${providerOperations.state} END`,
      url: null,
      reopenReason: null,
      endedAt: sql`coalesce(${providerOperations.endedAt}, clock_timestamp())`,
    })
    .where(eq(providerOperations.expertId, expertId))
    .returning();
}

export async function markHandedIn(tx: Tx, operationId: string): Promise<void> {
  await tx
    .update(providerOperations)
    .set({ state: 'waiting', handedInAt: sql`clock_timestamp()` })
    .where(eq(providerOperations.id, operationId));
}

export async function queueCleanup(tx: Tx, operationId: string): Promise<void> {
  await enqueueInTx(tx, 'pipeline.cleanup_provider', { operationId });
}

/**
 * Removes what the provider holds for work that has ended, and does nothing for
 * live work. It is safe to repeat and takes no expert lock. Cleaning up also
 * stops the provider from making this work if its create arrives later.
 */
export async function cleanUpWithProvider(
  {
    db,
    env,
    ports,
    signal,
  }: Pick<ProviderDeps, 'db' | 'env' | 'signal'> & {
    ports: Pick<Ports, 'identity' | 'esign'>;
  },
  operationId: string,
): Promise<void> {
  const operation = await readOperation(db, operationId);
  if (operation === null || isLive(operation.state)) return;
  const { kind, provider } = operation;
  // Another provider would know nothing about this work.
  if (provider !== (kind === 'identity' ? env.IDENTITY_PROVIDER : env.ESIGN_PROVIDER)) {
    throw providerUnavailable();
  }
  const retainPdfKey = await readHeldPdfKey(db, operation);
  await callProvider(signal, () =>
    kind === 'identity'
      ? ports.identity.cleanup(operationId)
      : ports.esign.cleanup(operationId, { retainPdfKey }),
  );
}

/** The signed PDF that must be kept as evidence, until erasure releases it. */
async function readHeldPdfKey(
  db: Db,
  { contractId, expertId }: ProviderOperation,
): Promise<string | null> {
  if (contractId === null) return null;
  const [held] = await db
    .select({ key: files.storageKey })
    .from(contracts)
    .innerJoin(
      files,
      and(eq(files.id, contracts.signedFileId), eq(files.ownerUserId, contracts.expertId)),
    )
    .where(
      and(
        eq(contracts.id, contractId),
        eq(contracts.expertId, expertId),
        isNotNull(contracts.signedAt),
        isNull(contracts.holdReleasedAt),
      ),
    );
  return held?.key ?? null;
}

/**
 * Creates the work with the provider, then saves its link. `save` returns null
 * if the work ended or changed in the meantime. Then nothing is saved, and
 * whatever the provider just made is cleaned up. It can also return a refusal,
 * which is thrown after everything it saved has been committed.
 */
export async function createAndSave<Created>(
  deps: ProviderDeps,
  operation: ProviderOperation,
  create: () => Promise<Created>,
  save: (tx: Tx, created: Created) => Promise<string | { refused: AppError } | null>,
): Promise<string> {
  checkProvider(deps, operation);
  let url: string | { refused: AppError } | null;
  try {
    const created = await callProvider(deps.signal, create);
    url = await deps.write(async (tx) => {
      const saved = await save(tx, created);
      if (saved === null) await queueCleanup(tx, operation.id);
      return saved;
    });
  } catch (error) {
    // The request may still have reached the provider. Erasure and
    // cancellation queue their own cleanup, but it may have run before this.
    await deps.write(async (tx) => {
      const current = await readOperation(tx, operation.id);
      if (current !== null && !isLive(current.state)) await queueCleanup(tx, current.id);
    });
    throw error;
  }
  if (url === null) throw staleState();
  if (typeof url !== 'string') throw url.refused;
  return url;
}

export type ProofState =
  'none' | 'starting' | 'open' | 'waiting' | 'rejected' | 'current' | 'expired';

/** What Start returns: the link, and the work it's for. */
export interface StartedWork {
  operationId: string;
  url: string;
}

export interface ProofView {
  state: ProofState;
  /**
   * The live work, or null if there is none. The page compares it with the one
   * from Start, so it can't open another one's link. It never gives access.
   */
  operationId: string | null;
  /** When identity proof expires or expired. A signed agreement never expires. */
  expiresAt: Date | null;
  /** When the expert came back and the provider had not decided yet. */
  waitingSince: Date | null;
  nextAction: 'start' | 'continue' | 'check_again' | 'wait_for_team' | 'none';
  /**
   * Whether starting again returns the link already saved. Also true while
   * `waiting`, because they may have come back without answering.
   */
  canContinue: boolean;
}

/**
 * Safe to show the expert: no provider details, and nothing private to ops. It
 * reads several times, so pass a transaction with one snapshot for all of them.
 */
export async function readProofView(
  tx: Tx,
  expertId: string,
  kind: ProviderOperationKind,
): Promise<ProofView> {
  const proof = await readProof(tx, expertId, kind);
  const none = { operationId: null, expiresAt: null, waitingSince: null, canContinue: false };
  if (proof !== null) {
    return { ...none, state: 'current', nextAction: 'none', expiresAt: proof.expiresAt };
  }
  const expiresAt = kind === 'identity' ? await readLastExpiry(tx, expertId) : null;
  const latest = await readLatestOperation(tx, expertId, kind);
  if (latest?.state === 'rejected' && latest.reopenedAt === null) {
    return { ...none, state: 'rejected', nextAction: 'wait_for_team' };
  }
  // Starting makes the same checks, so it can't refuse what this offers.
  const canStart =
    (await isAccountAllowed(tx, expertId)) &&
    (await readStartAccess(tx, expertId, kind)) === 'allowed';
  if (latest !== null && isLive(latest.state)) {
    const live = { operationId: latest.id, expiresAt, waitingSince: latest.handedInAt };
    if (latest.state === 'creating') {
      const nextAction = canStart ? 'start' : 'none';
      return { ...live, state: 'starting', nextAction, canContinue: false };
    }
    const canContinue = canStart && latest.url !== null;
    return {
      ...live,
      state: latest.state === 'open' ? 'open' : 'waiting',
      // They may have already answered, so they can always ask for the result.
      nextAction: latest.state === 'open' && canContinue ? 'continue' : 'check_again',
      canContinue,
    };
  }
  return {
    ...none,
    state: expiresAt === null ? 'none' : 'expired',
    expiresAt,
    nextAction: canStart ? 'start' : 'none',
  };
}

/** Only called when there is no current proof, so this date has passed. */
async function readLastExpiry(tx: Db | Tx, expertId: string): Promise<Date | null> {
  const [newest] = await tx
    .select({ status: identityVerifications.status, expiresAt: identityVerifications.expiresAt })
    .from(identityVerifications)
    .where(
      and(
        eq(identityVerifications.expertId, expertId),
        inArray(identityVerifications.status, ['approved', 'rejected']),
        isNotNull(identityVerifications.completedAt),
      ),
    )
    .orderBy(desc(identityVerifications.completedAt), desc(identityVerifications.id))
    .limit(1);
  return newest?.status === 'approved' ? newest.expiresAt : null;
}

/** For `files.viewContractPdf`, which checks access again before giving out a link. */
async function readSignedContractId(tx: Tx, expertId: string): Promise<string | null> {
  const [signed] = await tx
    .select({ id: contracts.id })
    .from(contracts)
    .innerJoin(contractTemplates, eq(contractTemplates.id, contracts.templateId))
    .where(
      and(
        eq(contracts.expertId, expertId),
        eq(contractTemplates.key, MSA_TEMPLATE_KEY),
        eq(contracts.status, 'signed'),
        isNotNull(contracts.signedFileId),
      ),
    )
    .orderBy(desc(contracts.signedAt), desc(contracts.id))
    .limit(1);
  return signed?.id ?? null;
}

/**
 * Why signing stopped, or null if it hasn't. If the text was refused, the
 * contract is still a draft that nobody could open. A decline is the expert's
 * own answer.
 */
async function readStopped(
  tx: Tx,
  expertId: string,
  { state }: ProofView,
): Promise<'declined' | 'text_refused' | null> {
  if (state !== 'rejected') return null;
  const latest = await readLatestOperation(tx, expertId, 'contract');
  if (latest?.contractId == null) return null;
  const [contract] = await tx
    .select({ status: contracts.status })
    .from(contracts)
    .where(and(eq(contracts.id, latest.contractId), eq(contracts.expertId, expertId)));
  return contract?.status === 'draft' ? 'text_refused' : 'declined';
}

const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

/** One kind of proof, all from the same moment. For the reply to a refresh. */
export function readMyProofView(
  db: Db,
  expertId: string,
  kind: ProviderOperationKind,
): Promise<ProofView> {
  return db.transaction(async (tx) => {
    await checkAccount(tx, expertId);
    return readProofView(tx, expertId, kind);
  }, snapshot);
}

/** `signingAvailable` is false while nothing can read the offer terms. */
export function readMyProof(
  db: Db,
  expertId: string,
  { signingAvailable }: { signingAvailable: boolean },
) {
  return db.transaction(async (tx) => {
    // Reads follow the same rule as actions, so Retry can't show the status again.
    await checkAccount(tx, expertId);
    const contract = await readProofView(tx, expertId, 'contract');
    const [person] = await tx
      .select({ legalName: expertProfiles.legalName, country: expertProfiles.countryCode })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expertId));
    return {
      identity: await readProofView(tx, expertId, 'identity'),
      contract: {
        ...contract,
        signedContractId: await readSignedContractId(tx, expertId),
        stopped: await readStopped(tx, expertId, contract),
        /** Signing needs both. Starting checks them again. */
        missingDetails: !person?.legalName?.trim() || !person.country?.trim(),
        available: signingAvailable,
      },
    };
  }, snapshot);
}

/** For ops. It includes their own reopen reason, but never a provider's reason. */
export function readExpertProof(db: Db, expertId: string) {
  const opsView = async (tx: Tx, kind: ProviderOperationKind) => {
    const latest = await readLatestOperation(tx, expertId, kind);
    const { state, expiresAt, waitingSince } = await readProofView(tx, expertId, kind);
    return {
      state,
      expiresAt,
      waitingSince,
      /** Reopening is off, and its route refuses everyone. */
      canReopen: false,
      operation:
        latest === null
          ? null
          : {
              id: latest.id,
              state: latest.state,
              createdAt: latest.createdAt,
              endedAt: latest.endedAt,
              reopenedAt: latest.reopenedAt,
              reopenReason: latest.reopenReason,
            },
    };
  };
  return db.transaction(async (tx) => {
    // An erased expert looks like they never existed.
    const [expert] = await tx
      .select({ id: expertProfiles.userId })
      .from(expertProfiles)
      .innerJoin(users, eq(users.id, expertProfiles.userId))
      .where(and(eq(expertProfiles.userId, expertId), isNull(users.anonymizedAt)));
    if (expert === undefined) throw notFound();
    return {
      identity: await opsView(tx, 'identity'),
      contract: {
        ...(await opsView(tx, 'contract')),
        signedContractId: await readSignedContractId(tx, expertId),
        stopped: await readStopped(tx, expertId, await readProofView(tx, expertId, 'contract')),
      },
    };
  }, snapshot);
}

export interface AgreementDownload {
  fileName: string;
  contentType: 'text/plain; charset=utf-8';
  /** Exactly what was saved when they agreed. Show it as plain text only. */
  text: string;
}

/**
 * The saved text of one of the expert's own agreements. An offer gives the text
 * from when it was first accepted, and a consent gives its own. Anything else
 * looks like it doesn't exist, including someone else's text and erased text.
 */
export function downloadAgreement(
  db: Db,
  expertId: string,
  source: { kind: 'offer' | 'consent'; id: string },
): Promise<AgreementDownload> {
  return retryableTransaction(db, async (tx) => {
    // Erasure takes the same lock, so the text can't be cleared during this check.
    const owner = (await lockUserRows(tx, [], [], [expertId])).get(expertId);
    const [account] = await tx
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, expertId));
    if (owner?.role !== 'expert' || owner.anonymizedAt !== null || account?.status !== 'active') {
      throw notFound();
    }
    const sourceId =
      source.kind === 'offer' ? agreementAddenda.offerId : agreementAddenda.consentId;
    const [saved] = await tx
      .select({ text: agreementAddenda.termsText })
      .from(agreementAddenda)
      .where(and(eq(agreementAddenda.expertId, expertId), eq(sourceId, source.id)))
      .orderBy(asc(agreementAddenda.acceptedAt), asc(agreementAddenda.id))
      .limit(1);
    if (saved?.text == null) throw notFound();
    return {
      // Only a fixed word and an ID, so no name or project title can get in.
      fileName: `agreement-${source.id}.txt`,
      contentType: 'text/plain; charset=utf-8',
      text: saved.text,
    };
  });
}

/**
 * Lets an expert try again after a rejected check or a declined contract.
 * Repeating the same request changes nothing.
 */
export async function reopenOperation(
  deps: ProviderDeps,
  opsId: string,
  { operationId, reason }: { operationId: string; reason: string },
): Promise<void> {
  const found = await readOperation(deps.db, operationId);
  if (found === null) throw notFound();
  const { expertId, kind } = found;
  await deps.write(async (tx) => {
    const applicationIds = await lockExpertWork(tx, deps.lifecycle, { expertId, opsId });
    const [actor] = await tx
      .select({ role: users.role, status: users.status })
      .from(users)
      .where(eq(users.id, opsId));
    if (actor?.role !== 'ops' || actor.status !== 'active') throw accountBlocked();

    const operation = await readOperation(tx, operationId);
    if (operation?.reopenedAt != null) {
      if (operation.reopenedBy === opsId && operation.reopenReason === reason) return;
      throw staleState();
    }
    const latest = await readLatestOperation(tx, expertId, kind);
    if (operation?.state !== 'rejected' || latest?.id !== operationId) throw staleState();

    const failed = (await readKindSteps(tx, kind, applicationIds)).some(
      ({ status }) => status === 'failed',
    );
    await saveReopened(tx, operationId, opsId, reason);
    await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
    // A reopened step has its own event, which only the applications module can record.
    if (!failed) {
      await recordModuleEvent(tx, events, {
        actor: { id: opsId, role: 'ops' },
        expertId,
        type: 'provider_operation.reopened',
        subjectType: 'provider_operation',
        subjectId: operationId,
        payload: { stepKind: kind },
      });
    }
    checkRequestDeadline(deps.signal);
  });
}

async function saveReopened(tx: Tx, operationId: string, opsId: string, reason: string) {
  await tx
    .update(providerOperations)
    .set({ reopenedAt: sql`clock_timestamp()`, reopenedBy: opsId, reopenReason: reason })
    .where(eq(providerOperations.id, operationId));
}
