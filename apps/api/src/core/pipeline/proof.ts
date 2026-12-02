import {
  contracts,
  contractTemplates,
  identityVerifications,
  providerOperations,
  type Db,
  type ProviderOperation,
  type ProviderOperationKind,
  type Tx,
} from '@aptura/db';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';

/** The key of the agreement every expert signs. */
export const MSA_TEMPLATE_KEY = 'msa';

export interface CurrentProof {
  decidedAt: Date;
  expiresAt: Date | null;
}

/**
 * The newest decided identity check counts, if it was approved and has not
 * expired. A pending check does not replace it, but a newer rejection does.
 * Pass `clock` (from `readDecisionClock`) to use one time for a whole decision.
 */
export async function readIdentityProof(
  tx: Db | Tx,
  expertId: string,
  clock?: string,
): Promise<CurrentProof | null> {
  const now = clock === undefined ? sql`clock_timestamp()` : sql`${clock}::timestamptz`;
  const [newest] = await tx
    .select({
      status: identityVerifications.status,
      decidedAt: identityVerifications.completedAt,
      expiresAt: identityVerifications.expiresAt,
      current: sql<boolean>`(${identityVerifications.expiresAt} IS NULL
        OR ${identityVerifications.expiresAt} > ${now})`,
    })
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
  return newest?.status === 'approved' && newest.current && newest.decidedAt !== null
    ? { decidedAt: newest.decidedAt, expiresAt: newest.expiresAt }
    : null;
}

/** A signed agreement that has not been voided. A new template version does not replace it. */
export async function readContractProof(
  tx: Db | Tx,
  expertId: string,
): Promise<CurrentProof | null> {
  const [signed] = await tx
    .select({ signedAt: contracts.signedAt })
    .from(contracts)
    .innerJoin(contractTemplates, eq(contractTemplates.id, contracts.templateId))
    .where(
      and(
        eq(contracts.expertId, expertId),
        eq(contractTemplates.key, MSA_TEMPLATE_KEY),
        eq(contracts.status, 'signed'),
        isNotNull(contracts.signedAt),
        isNotNull(contracts.signedFileId),
        isNull(contracts.voidedAt),
      ),
    )
    .orderBy(desc(contracts.signedAt), desc(contracts.id))
    .limit(1);
  return signed?.signedAt == null ? null : { decidedAt: signed.signedAt, expiresAt: null };
}

export function readProof(
  tx: Db | Tx,
  expertId: string,
  kind: ProviderOperationKind,
  clock?: string,
) {
  return kind === 'identity'
    ? readIdentityProof(tx, expertId, clock)
    : readContractProof(tx, expertId);
}

/** The newest work of this kind with a provider. At most one can be live. */
export async function readLatestOperation(
  tx: Db | Tx,
  expertId: string,
  kind: ProviderOperationKind,
): Promise<ProviderOperation | null> {
  const [operation] = await tx
    .select()
    .from(providerOperations)
    .where(and(eq(providerOperations.expertId, expertId), eq(providerOperations.kind, kind)))
    .orderBy(desc(providerOperations.createdAt), desc(providerOperations.id))
    .limit(1);
  return operation ?? null;
}
