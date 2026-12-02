import {
  contracts,
  files,
  identityVerifications,
  providerOperations,
  type ContractStatus,
  type IdentityVerificationStatus,
  type ProviderOperationState,
  type Tx,
} from '@aptura/db';
import { PROVIDER_OPERATION_KINDS } from '@aptura/db/enums';
import { and, eq } from 'drizzle-orm';
import {
  defineEvents,
  withEventChecks,
  type VerifiedEventSubject,
} from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

const identity = {
  subjectType: 'identity_verification',
  payload: { operationId: f.id() },
} as const;
const contract = {
  subjectType: 'contract',
  payload: { operationId: f.id(), templateVersionId: f.id() },
} as const;

const definitions = defineEvents({
  'identity.started': identity,
  'identity.submitted': identity,
  'identity.approved': identity,
  'identity.rejected': identity,
  'identity.cancelled': {
    subjectType: 'identity_verification',
    /** Null for a check from before operations existed. */
    payload: {
      operationId: f.nullable(f.id()),
      cause: f.enum(['replaced', 'application_closed', 'expert_erased']),
    },
  },
  'contract.sent': contract,
  'contract.signed': contract,
  'contract.declined': contract,
  'contract.voided': {
    subjectType: 'contract',
    payload: {
      operationId: f.nullable(f.id()),
      cause: f.enum(['application_closed', 'terms_changed', 'expert_erased']),
    },
  },
  'provider_operation.reopened': {
    subjectType: 'provider_operation',
    payload: { stepKind: f.enum(PROVIDER_OPERATION_KINDS) },
  },
});

type Actor = 'expert' | null;

function allowedActor(event: VerifiedEventSubject, actors: readonly Actor[]): boolean {
  if (event.actor === null) return actors.includes(null);
  return (
    event.actor.role === 'expert' && actors.includes('expert') && event.actor.id === event.expertId
  );
}

/** The saved check and its operation must be this expert's, and already show the change. */
async function checkSavedAs(
  tx: Tx,
  event: VerifiedEventSubject,
  operationId: string | null,
  actors: readonly Actor[],
  status: IdentityVerificationStatus,
  state: ProviderOperationState,
): Promise<boolean> {
  if (event.expertId === undefined || !allowedActor(event, actors)) return false;
  const [saved] = await tx
    .select({
      status: identityVerifications.status,
      operationId: providerOperations.id,
      state: providerOperations.state,
    })
    .from(identityVerifications)
    .leftJoin(
      providerOperations,
      and(
        eq(providerOperations.identityVerificationId, identityVerifications.id),
        eq(providerOperations.expertId, identityVerifications.expertId),
      ),
    )
    .where(
      and(
        eq(identityVerifications.id, event.subjectId),
        eq(identityVerifications.expertId, event.expertId),
      ),
    );
  return (
    saved?.status === status &&
    saved.operationId === operationId &&
    (operationId === null || saved.state === state)
  );
}

/** The saved contract and its operation must be this expert's, and already show the change. */
async function contractSavedAs(
  tx: Tx,
  event: VerifiedEventSubject,
  payload: { operationId: string | null; templateVersionId?: string; cause?: string },
  actors: readonly Actor[],
  status: ContractStatus,
  state: ProviderOperationState,
): Promise<boolean> {
  if (event.expertId === undefined || !allowedActor(event, actors)) return false;
  const [saved] = await tx
    .select({
      status: contracts.status,
      voidReason: contracts.voidReason,
      templateVersionId: contracts.templateVersionId,
      sha256: contracts.signedSha256,
      fileSha256: files.sha256,
      operationId: providerOperations.id,
      state: providerOperations.state,
    })
    .from(contracts)
    .leftJoin(
      providerOperations,
      and(
        eq(providerOperations.contractId, contracts.id),
        eq(providerOperations.expertId, contracts.expertId),
      ),
    )
    .leftJoin(
      files,
      and(eq(files.id, contracts.signedFileId), eq(files.ownerUserId, contracts.expertId)),
    )
    .where(and(eq(contracts.id, event.subjectId), eq(contracts.expertId, event.expertId)));
  return (
    saved?.status === status &&
    saved.operationId === payload.operationId &&
    (payload.operationId === null || saved.state === state) &&
    (payload.cause === undefined || saved.voidReason === payload.cause) &&
    (payload.templateVersionId === undefined ||
      saved.templateVersionId === payload.templateVersionId) &&
    (status !== 'signed' || (saved.sha256 !== null && saved.sha256 === saved.fileSha256))
  );
}

/** Null is the system: a provider's answer, or a change caused by something else. */
export const providerEvents = withEventChecks(definitions, {
  'identity.started': (tx, event, { operationId }) =>
    checkSavedAs(tx, event, operationId, ['expert', null], 'pending', 'open'),
  'identity.submitted': (tx, event, { operationId }) =>
    checkSavedAs(tx, event, operationId, ['expert'], 'pending', 'waiting'),
  'identity.approved': (tx, event, { operationId }) =>
    checkSavedAs(tx, event, operationId, [null], 'approved', 'approved'),
  'identity.rejected': (tx, event, { operationId }) =>
    checkSavedAs(tx, event, operationId, [null], 'rejected', 'rejected'),
  'identity.cancelled': (tx, event, { operationId, cause }) =>
    cause === 'expert_erased' || (operationId === null) === (cause === 'replaced')
      ? checkSavedAs(tx, event, operationId, [null], 'cancelled', 'cancelled')
      : Promise.resolve(false),
  'contract.sent': (tx, event, payload) =>
    contractSavedAs(tx, event, payload, ['expert', null], 'sent', 'open'),
  'contract.signed': (tx, event, payload) =>
    contractSavedAs(tx, event, payload, [null], 'signed', 'approved'),
  'contract.declined': (tx, event, payload) =>
    contractSavedAs(tx, event, payload, [null], 'declined', 'rejected'),
  'contract.voided': (tx, event, payload) =>
    contractSavedAs(tx, event, payload, [null], 'voided', 'cancelled'),
  'provider_operation.reopened': async (tx, event, { stepKind }) => {
    if (event.expertId === undefined || event.actor?.role !== 'ops') return false;
    const [saved] = await tx
      .select({
        kind: providerOperations.kind,
        state: providerOperations.state,
        reopenedBy: providerOperations.reopenedBy,
      })
      .from(providerOperations)
      .where(
        and(
          eq(providerOperations.id, event.subjectId),
          eq(providerOperations.expertId, event.expertId),
        ),
      );
    return (
      saved?.kind === stepKind && saved.state === 'rejected' && saved.reopenedBy === event.actor.id
    );
  },
});
