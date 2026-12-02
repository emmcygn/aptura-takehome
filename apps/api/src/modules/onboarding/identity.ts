import {
  identityVerifications,
  newId,
  providerOperations,
  type IdentityVerification,
  type ProviderOperation,
  type Tx,
} from '@aptura/db';
import type { IdentityPort } from '@aptura/ports';
import { and, eq, sql } from 'drizzle-orm';
import type { RecordEvents } from '../../contracts/agreements.js';
import type { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { events } from './events.js';
import {
  advanceAll,
  callProvider,
  checkAccount,
  checkProvider,
  createAndSave,
  databaseNow,
  endOperation,
  isLive,
  lockExpertWork,
  markHandedIn,
  queueCleanup,
  readAllowedLiveOperation,
  readLiveOperation,
  readOperation,
  readStartAccess,
  startRefusal,
  type ProviderActor,
  type ProviderDeps,
  type StartedWork,
} from './operations.js';

/** How long an approved identity check lasts in this demo. */
export const IDENTITY_VALID_DAYS = 730;

const DAY_MS = 86_400_000;
const MAX_REASON = 1_000;

type Answer = Awaited<ReturnType<IdentityPort['getResult']>>;

/** Starts an identity check, or returns the link to the one already started. */
export async function startIdentity(deps: ProviderDeps, expertId: string): Promise<StartedWork> {
  const reserved = await deps.write((tx) => reserveIdentity(tx, deps, expertId));
  if ('refused' in reserved) throw reserved.refused;
  const { operation } = reserved;
  const url =
    operation.url ?? (await openIdentity(deps, operation, { id: expertId, role: 'expert' }));
  return { operationId: operation.id, url };
}

/** A refusal is returned, not thrown, so any expiry found here is still saved. */
async function reserveIdentity(
  tx: Tx,
  deps: ProviderDeps,
  expertId: string,
): Promise<{ operation: ProviderOperation } | { refused: AppError }> {
  const applicationIds = await lockExpertWork(tx, deps.lifecycle, { expertId });
  await checkAccount(tx, expertId);
  await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
  const refused = startRefusal(await readStartAccess(tx, expertId, 'identity'));
  if (refused !== null) return { refused };

  const live = await readLiveOperation(tx, expertId, 'identity');
  if (live !== null) return { operation: live };

  // A check can only be pending without live work if it is from before operations existed.
  for (const { id } of await cancelPending(tx, expertId)) {
    await recordCancelled(tx, expertId, id, { operationId: null, cause: 'replaced' });
  }
  const [operation] = await tx
    .insert(providerOperations)
    .values({
      id: newId(),
      expertId,
      kind: 'identity',
      provider: deps.env.IDENTITY_PROVIDER,
      // After the user lock, so the newest operation is the one that locked last.
      createdAt: sql`clock_timestamp()`,
    })
    .returning();
  if (operation === undefined) throw new Error('The operation was not saved');
  await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
  checkRequestDeadline(deps.signal);
  return { operation };
}

/** Creates the check with the provider, or finds the one it already made, then saves its link. */
export function openIdentity(
  deps: ProviderDeps,
  operation: ProviderOperation,
  actor: ProviderActor,
): Promise<string> {
  const { id: operationId, expertId } = operation;
  return createAndSave(
    deps,
    operation,
    () =>
      deps.ports.identity.createSession({
        operationId,
        expertId,
        returnUrl: new URL('/onboarding', deps.env.EXPERT_APP_URL).href,
      }),
    async (tx, { providerRef, url }) => {
      const applicationIds = await lockExpertWork(tx, deps.lifecycle, { expertId });
      await checkAccount(tx, expertId);
      const current = await readOperation(tx, operationId);
      if (current?.expertId !== expertId || !isLive(current.state)) return null;
      // Another request saved the same link first.
      if (current.url !== null) return current.url;
      await saveIdentityLink(tx, current, providerRef, url, actor);
      await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
      return url;
    },
  );
}

async function saveIdentityLink(
  tx: Tx,
  { id: operationId, expertId, provider }: ProviderOperation,
  providerReference: string,
  url: string,
  actor: ProviderActor,
) {
  const checkId = newId();
  await tx
    .insert(identityVerifications)
    .values({ id: checkId, expertId, provider, providerReference });
  await tx
    .update(providerOperations)
    .set({ state: 'open', url, identityVerificationId: checkId })
    .where(eq(providerOperations.id, operationId));
  await recordModuleEvent(tx, events, {
    actor,
    expertId,
    type: 'identity.started',
    subjectType: 'identity_verification',
    subjectId: checkId,
    payload: { operationId },
  });
}

/** The expert came back. Asks the provider for the result, and saves the first final one. */
export async function refreshIdentity(deps: ProviderDeps, expertId: string): Promise<void> {
  const operation = await readAllowedLiveOperation(deps, expertId, 'identity');
  if (operation !== null) {
    await checkIdentity(deps, operation, { id: expertId, role: 'expert' });
  }
}

/** `actor` is null for the sweep, which cannot tell whether the expert came back. */
export async function checkIdentity(
  deps: ProviderDeps,
  operation: ProviderOperation,
  actor: ProviderActor,
): Promise<void> {
  if (operation.state === 'creating') {
    await openIdentity(deps, operation, actor);
    return;
  }
  const check = await readOwnCheck(deps.db, operation);
  if (check?.status !== 'pending') return;
  checkProvider(deps, operation);
  const answer = await callProvider(deps.signal, () =>
    deps.ports.identity.getResult(check.providerReference),
  );
  if (answer.status === 'pending' && actor === null) return;
  await deps.write((tx) => settleIdentity(tx, deps, operation, check, answer, actor));
}

async function readOwnCheck(
  tx: ProviderDeps['db'] | Tx,
  { expertId, identityVerificationId }: ProviderOperation,
): Promise<IdentityVerification | undefined> {
  if (identityVerificationId === null) return undefined;
  const [check] = await tx
    .select()
    .from(identityVerifications)
    .where(
      and(
        eq(identityVerifications.id, identityVerificationId),
        eq(identityVerifications.expertId, expertId),
      ),
    );
  return check;
}

async function settleIdentity(
  tx: Tx,
  deps: ProviderDeps,
  { id: operationId, expertId }: ProviderOperation,
  asked: IdentityVerification,
  answer: Answer,
  actor: ProviderActor,
): Promise<void> {
  const applicationIds = await lockExpertWork(tx, deps.lifecycle, { expertId });
  await checkAccount(tx, expertId);
  const current = await readOperation(tx, operationId);
  if (current?.expertId !== expertId || !isLive(current.state)) return;
  const check = await readOwnCheck(tx, current);
  if (
    check?.id !== asked.id ||
    check.status !== 'pending' ||
    check.providerReference !== asked.providerReference
  )
    return;

  const event = {
    expertId,
    subjectType: 'identity_verification' as const,
    subjectId: check.id,
    payload: { operationId },
  };
  if (answer.status === 'pending') {
    if (current.state !== 'open') return;
    await markHandedIn(tx, operationId);
    await recordModuleEvent(tx, events, { ...event, actor, type: 'identity.submitted' });
  } else {
    await saveIdentityResult(tx, check.id, answer.status, answer.reason);
    await endOperation(tx, operationId, answer.status);
    // The provider decided this, whoever asked for the result.
    await recordModuleEvent(tx, events, {
      ...event,
      actor: null,
      type: answer.status === 'approved' ? 'identity.approved' : 'identity.rejected',
    });
  }
  await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
}

async function saveIdentityResult(
  tx: Tx,
  checkId: string,
  status: 'approved' | 'rejected',
  reason: string | undefined,
) {
  const completedAt = await databaseNow(tx);
  await tx
    .update(identityVerifications)
    .set(
      status === 'approved'
        ? {
            status: 'approved',
            completedAt,
            expiresAt: new Date(completedAt.getTime() + IDENTITY_VALID_DAYS * DAY_MS),
          }
        : {
            status: 'rejected',
            completedAt,
            // Private. It is never shown or logged, and erasure clears it.
            failureReason: reason?.slice(0, MAX_REASON) ?? null,
          },
    )
    .where(eq(identityVerifications.id, checkId));
}

/** The caller holds every lock from `lockProviderRows`, and the operation is live. */
export async function cancelIdentityWork(tx: Tx, operation: ProviderOperation): Promise<void> {
  const { id: operationId, expertId, identityVerificationId } = operation;
  await endOperation(tx, operationId, 'cancelled');
  await queueCleanup(tx, operationId);
  if (identityVerificationId === null) return; // The provider never replied, so there is no check.
  const [cancelled] = await cancelPending(tx, expertId, identityVerificationId);
  if (cancelled === undefined) return;
  await recordCancelled(tx, expertId, cancelled.id, { operationId, cause: 'application_closed' });
}

/** Cancels the expert's pending check, if there is one. At most one can be pending. */
function cancelPending(tx: Tx, expertId: string, checkId?: string) {
  return tx
    .update(identityVerifications)
    .set({ status: 'cancelled' })
    .where(
      and(
        checkId === undefined ? undefined : eq(identityVerifications.id, checkId),
        eq(identityVerifications.expertId, expertId),
        eq(identityVerifications.status, 'pending'),
      ),
    )
    .returning({ id: identityVerifications.id });
}

/**
 * Cancels the pending check. Only for erasure: the caller holds all the
 * expert's checks, and has already ended their operations.
 */
export async function cancelChecksForErasure(
  tx: Tx,
  expertId: string,
  ended: readonly ProviderOperation[],
  recordEvents: RecordEvents,
): Promise<void> {
  for (const { id } of await cancelPending(tx, expertId)) {
    if (!recordEvents) continue;
    const operation = ended.find(({ identityVerificationId }) => identityVerificationId === id);
    await recordCancelled(tx, expertId, id, {
      operationId: operation?.id ?? null,
      cause: 'expert_erased',
    });
  }
}

async function recordCancelled(
  tx: Tx,
  expertId: string,
  checkId: string,
  payload:
    | { operationId: null; cause: 'replaced' }
    | { operationId: string; cause: 'application_closed' }
    | { operationId: string | null; cause: 'expert_erased' },
) {
  await recordModuleEvent(tx, events, {
    actor: null,
    expertId,
    type: 'identity.cancelled',
    subjectType: 'identity_verification',
    subjectId: checkId,
    payload,
  });
}
