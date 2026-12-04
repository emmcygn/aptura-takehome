import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  contracts,
  contractTemplates,
  contractTemplateVersions,
  expertProfiles,
  files,
  newId,
  providerOperations,
  users,
  type Contract,
  type Db,
  type ProviderOperation,
  type Tx,
} from '@aptura/db';
import { AgreementTextError, checkAgreement, type BlobStore } from '@aptura/ports';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { RecordEvents } from '../../contracts/agreements.js';
import type { ReadOfferTerms } from '../../contracts/provider-work.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { saveSignedContractFile, SIGNED_CONTRACT_KEY } from '../../core/files/service.js';
import { verifyUploadInWorker } from '../../core/files/verify-upload.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { MSA_TEMPLATE_KEY } from '../../core/pipeline/proof.js';
import { events } from './events.js';
import {
  buildMsaData,
  hasSameTerms,
  hasTemplateText,
  readSigner,
  renderMsa,
  UnusableTemplateError,
  type MsaData,
} from './msa.js';
import {
  advanceAll,
  callProvider,
  checkAccount,
  checkProvider,
  cleanUpWithProvider,
  createAndSave,
  databaseNow,
  endOperation,
  isLive,
  lockExpertWork,
  lockProviderRows,
  markHandedIn,
  providerUnavailable,
  queueCleanup,
  readAllowedLiveOperation,
  readLiveOperation,
  readOperation,
  readStartAccess,
  staleState,
  startRefusal,
  type ProviderActor,
  type ProviderDeps,
  type StartedWork,
} from './operations.js';

const PDF = 'application/pdf';
const MAX_PDF_BYTES = 10 * 1024 * 1024;
/** The first check can take 15.5 seconds (see `verify-upload.ts`). */
const PDF_CHECK_TIMEOUT_MS = 16_000;

/** Starts the agreement, or returns the link to the one already started. */
export async function startContract(deps: ProviderDeps, expertId: string): Promise<StartedWork> {
  const { readOfferTerms } = deps;
  if (readOfferTerms === null) throw providerUnavailable();
  for (let attempt = 1; attempt <= MAX_PREPARE_ATTEMPTS; attempt += 1) {
    const prepared = await prepareContract(deps, readOfferTerms, expertId);
    const reserved = await deps.write((tx) =>
      reserveContract(tx, deps, readOfferTerms, expertId, prepared),
    );
    if ('refused' in reserved) throw reserved.refused;
    if ('changed' in reserved) continue;
    const { operation } = reserved;
    const operationId = operation.id;
    if (operation.url === null) {
      const url = await openContract(deps, operation, { id: expertId, role: 'expert' });
      return { operationId, url };
    }
    // It may already be signed, so a newer rule can hide the link but change nothing.
    const contract = await readOwnContract(deps.db, operation);
    if (contract === undefined || !(await canSend(deps.db, contract))) throw textRefused();
    return { operationId, url: operation.url };
  }
  throw staleState();
}

const MAX_PREPARE_ATTEMPTS = 3;

const refuse = (reason: string, message: string) =>
  new AppError({ code: 'PRECONDITION_FAILED', reason, message });

const templateMissing = () =>
  refuse(
    'template_missing',
    'The agreement is not ready yet. experts@aptura.example is a demo placeholder and is not monitored.',
  );

const detailsMissing = () =>
  refuse('steps_unfinished', 'Add your legal name and country before you sign.');

const needsTeam = () =>
  refuse(
    'step_locked',
    'You can’t start this again. experts@aptura.example is a demo placeholder and is not monitored.',
  );

/** The agreement's text, or the signer's name or email, can't be used. */
const textRefused = () =>
  refuse(
    'agreement_text_refused',
    'We can’t prepare your agreement. experts@aptura.example is a demo placeholder and is not monitored.',
  );

const termsOutOfDate = () =>
  staleState('Your agreement is out of date. Review the new one before you sign.');

interface Draft {
  contractId: string;
  isNew: boolean;
  version: { id: string; templateId: string; body: string };
  mergeData: MsaData;
}

interface Prepared {
  contractId: string;
  effectiveDate: string;
  /** Null if there was nothing to check, or it was refused. */
  checked: { draft: Draft; canSend: boolean } | null;
  /** Ended work that the provider has finished cleaning up. */
  cleaned: readonly string[];
}

/**
 * The slow work before a new contract is saved, with no transaction. Cleans up
 * earlier unsent work, then checks the whole agreement with its new ID. It only
 * takes a snapshot, so `reserveContract` checks everything again under its locks.
 */
async function prepareContract(
  deps: ProviderDeps,
  readOfferTerms: ReadOfferTerms,
  expertId: string,
): Promise<Prepared> {
  const { db } = deps;
  // Cleaning up old work calls the provider, so check the account first.
  const live = await readAllowedLiveOperation(deps, expertId, 'contract');
  const [contractId, effectiveDate] = [newId(), await today(db)];
  const prepared: Prepared = { contractId, effectiveDate, checked: null, cleaned: [] };
  if (live !== null) return prepared;
  if ((await readStartAccess(db, expertId, 'contract')) !== 'allowed') return prepared;
  const draft = await readDraft(db, readOfferTerms, expertId, prepared);
  if ('refused' in draft) return prepared;

  const cleaned = await readUnsentWork(db, expertId);
  // If one fails, so does this. Its queued job stays, and will try again.
  for (const id of cleaned) await cleanUpWithProvider(deps, id);
  const { version, mergeData } = draft;
  return {
    ...prepared,
    cleaned,
    checked: {
      draft,
      canSend: await checkText({ contractId: draft.contractId, body: version.body, mergeData }),
    },
  };
}

async function today(db: Db): Promise<string> {
  return (await db.transaction((tx) => databaseNow(tx))).toISOString().slice(0, 10);
}

/**
 * Ended work whose contract was never sent. The provider may still have saved
 * an envelope for it, if its reply was lost. Nobody was given its link.
 */
async function readUnsentWork(tx: Db | Tx, expertId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: providerOperations.id })
    .from(providerOperations)
    .innerJoin(
      contracts,
      and(
        eq(contracts.id, providerOperations.contractId),
        eq(contracts.expertId, providerOperations.expertId),
      ),
    )
    .where(
      and(
        eq(providerOperations.expertId, expertId),
        eq(providerOperations.kind, 'contract'),
        inArray(providerOperations.state, ['cancelled', 'rejected']),
        isNull(contracts.esignReference),
      ),
    )
    .orderBy(providerOperations.id);
  return rows.map(({ id }) => id);
}

/**
 * Whether the whole agreement can be signed. Only an `AgreementTextError` means
 * that its text or signer never can be. Anything else, such as a missing font
 * or a mistake in the code, is thrown as it is.
 */
async function checkText({
  contractId,
  body,
  mergeData,
}: {
  contractId: string;
  body: string;
  mergeData: unknown;
}): Promise<boolean> {
  if (!hasTemplateText(body, mergeData)) return false;
  try {
    await checkAgreement({ contractId, ...renderMsa(mergeData), signer: readSigner(mergeData) });
    return true;
  } catch (error) {
    if (error instanceof AgreementTextError) return false;
    throw error;
  }
}

/** Checks a saved contract against the exact template version it was made from. */
async function canSend(
  db: Db,
  { id: contractId, templateVersionId, mergeData }: Contract,
): Promise<boolean> {
  const [version] = await db
    .select({ body: contractTemplateVersions.body })
    .from(contractTemplateVersions)
    .where(eq(contractTemplateVersions.id, templateVersionId));
  return version !== undefined && checkText({ contractId, body: version.body, mergeData });
}

/**
 * Returns the live contract, or saves a new one. If the live one was never
 * sent and is out of date, voids it and refuses, so the expert reviews a new
 * one first. A sent contract is always kept, because it may already be signed.
 *
 * Returns `changed` if anything prepared is out of date, after saving nothing
 * new. A refusal is returned, not thrown, so a void or expiry saved here is kept.
 */
async function reserveContract(
  tx: Tx,
  deps: ProviderDeps,
  readOfferTerms: ReadOfferTerms,
  expertId: string,
  prepared: Prepared,
): Promise<{ operation: ProviderOperation } | { refused: AppError } | { changed: true }> {
  const applicationIds = await lockExpertWork(tx, deps.lifecycle, { expertId });
  await checkAccount(tx, expertId);
  await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
  const refused = startRefusal(await readStartAccess(tx, expertId, 'contract'));
  if (refused !== null) return { refused };

  const live = await readLiveOperation(tx, expertId, 'contract');
  if (live !== null) {
    if (live.state !== 'creating') return { operation: live };
    const saved = await readOwnContract(tx, live);
    if (hasSameTerms(saved?.mergeData, await readOfferTerms(tx, expertId))) {
      return { operation: live };
    }
    if (saved?.status !== 'draft') return { refused: needsTeam() };
    await voidContractWork(tx, live, 'terms_changed');
    await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
    return { refused: termsOutOfDate() };
  }

  const draft = await readDraft(tx, readOfferTerms, expertId, prepared);
  if ('refused' in draft) return draft;
  const { checked, cleaned } = prepared;
  const unsent = await readUnsentWork(tx, expertId);
  if (
    checked === null ||
    !isDeepStrictEqual(draft, checked.draft) ||
    unsent.some((id) => !cleaned.includes(id))
  ) {
    return { changed: true };
  }
  if (!checked.canSend) return { refused: textRefused() };

  await saveDraft(tx, expertId, draft);
  const [operation] = await tx
    .insert(providerOperations)
    .values({
      id: newId(),
      expertId,
      kind: 'contract',
      contractId: draft.contractId,
      provider: deps.env.ESIGN_PROVIDER,
      // After the user lock, so the newest operation is the one that locked last.
      createdAt: sql`clock_timestamp()`,
    })
    .returning();
  if (operation === undefined) throw new Error('The operation was not saved');
  await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
  checkRequestDeadline(deps.signal);
  return { operation };
}

/**
 * Builds the new contract, or says why it can't be made. It saves nothing. The
 * same inputs always give the same result, so it can be compared later. The
 * caller has checked that there is no live operation.
 */
async function readDraft(
  tx: Db | Tx,
  readOfferTerms: ReadOfferTerms,
  expertId: string,
  { contractId, effectiveDate }: Pick<Prepared, 'contractId' | 'effectiveDate'>,
): Promise<Draft | { refused: AppError }> {
  const version = await readPublishedMsa(tx);
  const [person] = await tx
    .select({
      legalName: expertProfiles.legalName,
      country: expertProfiles.countryCode,
      email: users.email,
    })
    .from(expertProfiles)
    .innerJoin(users, eq(users.id, expertProfiles.userId))
    .where(eq(expertProfiles.userId, expertId));
  if (version === null) return { refused: templateMissing() };
  // Only spaces would still be missing from the agreement.
  if (!person?.legalName?.trim() || !person.country?.trim()) return { refused: detailsMissing() };
  let mergeData: MsaData;
  try {
    mergeData = buildMsaData({
      body: version.body,
      effectiveDate,
      legalName: person.legalName,
      country: person.country,
      email: person.email,
      offerTerms: await readOfferTerms(tx, expertId),
    });
  } catch (error) {
    if (error instanceof UnusableTemplateError) return { refused: templateMissing() };
    throw error;
  }
  if (!hasTemplateText(version.body, mergeData)) return { refused: templateMissing() };

  const open = await tx
    .select({
      id: contracts.id,
      status: contracts.status,
      operationId: providerOperations.id,
    })
    .from(contracts)
    .leftJoin(providerOperations, eq(providerOperations.contractId, contracts.id))
    .where(
      and(
        eq(contracts.expertId, expertId),
        eq(contracts.templateId, version.templateId),
        inArray(contracts.status, ['draft', 'sent']),
      ),
    )
    .orderBy(contracts.id);
  // A sent one may already be signed, and an operation can't share its contract.
  if (open.some(({ status, operationId }) => status === 'sent' || operationId !== null)) {
    return { refused: needsTeam() };
  }
  // A draft that never had an operation was never sent, so it can be used again.
  const [reused] = open;
  return { contractId: reused?.id ?? contractId, isNew: reused === undefined, version, mergeData };
}

/** The latest published version. A draft version can't be sent. */
async function readPublishedMsa(tx: Db | Tx) {
  const [version] = await tx
    .select({
      id: contractTemplateVersions.id,
      templateId: contractTemplateVersions.templateId,
      body: contractTemplateVersions.body,
    })
    .from(contractTemplateVersions)
    .innerJoin(contractTemplates, eq(contractTemplates.id, contractTemplateVersions.templateId))
    .where(
      and(
        eq(contractTemplates.key, MSA_TEMPLATE_KEY),
        isNotNull(contractTemplateVersions.publishedAt),
      ),
    )
    .orderBy(desc(contractTemplateVersions.version))
    .limit(1);
  return version ?? null;
}

async function saveDraft(
  tx: Tx,
  expertId: string,
  { contractId: id, isNew, version, mergeData }: Draft,
): Promise<void> {
  const [onlyOffer, ...otherOffers] = mergeData.offer_terms;
  const values = {
    templateVersionId: version.id,
    offerId: otherOffers.length === 0 ? (onlyOffer?.offerId ?? null) : null,
    mergeData,
  };
  if (isNew) {
    await tx
      .insert(contracts)
      .values({ id, expertId, templateId: version.templateId, status: 'draft', ...values });
  } else {
    await tx.update(contracts).set(values).where(eq(contracts.id, id));
  }
}

/** The operation's contract. Always checks the owner. */
async function readOwnContract(
  tx: Db | Tx,
  { contractId, expertId }: ProviderOperation,
): Promise<Contract | undefined> {
  if (contractId === null) return undefined;
  const [saved] = await tx
    .select()
    .from(contracts)
    .where(and(eq(contracts.id, contractId), eq(contracts.expertId, expertId)));
  return saved;
}

/**
 * Sends the saved contract, or finds the one already sent, then saves its link.
 * If its text can never be signed, ends the work and leaves the contract as an
 * unsent draft. That isn't a decline, and the same text is never sent again.
 */
export async function openContract(
  deps: ProviderDeps,
  operation: ProviderOperation,
  actor: ProviderActor,
): Promise<string> {
  const { id: operationId, expertId } = operation;
  const { readOfferTerms } = deps;
  const sent = await readOwnContract(deps.db, operation);
  if (readOfferTerms === null || sent === undefined) throw providerUnavailable();
  // Outside `callProvider`, so a missing font or a mistake keeps its own error.
  const envelope = (await canSend(deps.db, sent))
    ? {
        operationId,
        contractId: sent.id,
        ...renderMsa(sent.mergeData),
        signer: readSigner(sent.mergeData),
        returnUrl: new URL('/onboarding', deps.env.EXPERT_APP_URL).href,
      }
    : null;
  return createAndSave(
    deps,
    operation,
    async () => {
      if (envelope === null) return null;
      try {
        return await deps.ports.esign.createEnvelope(envelope);
      } catch (error) {
        // `callProvider` would hide it, and the same text would be sent again.
        if (error instanceof AgreementTextError) return null;
        throw error;
      }
    },
    async (tx, created) => {
      const applicationIds = await lockExpertWork(tx, deps.lifecycle, { expertId });
      await checkAccount(tx, expertId);
      const current = await readOperation(tx, operationId);
      if (current?.expertId !== expertId || !isLive(current.state)) return null;
      // Another request saved the same link first. It may already be signed, so keep it.
      if (current.url !== null) return created === null ? { refused: textRefused() } : current.url;
      const saved = await readOwnContract(tx, current);
      if (saved?.id !== sent.id || saved.status !== 'draft') return { refused: needsTeam() };
      if (
        !hasSameTerms(saved.mergeData, await readOfferTerms(tx, expertId)) ||
        saved.templateVersionId !== sent.templateVersionId ||
        !isDeepStrictEqual(saved.mergeData, sent.mergeData)
      ) {
        await voidContractWork(tx, current, 'terms_changed');
        await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
        return null;
      }
      if (created === null) {
        await endOperation(tx, operationId, 'rejected');
        // An earlier create may have reached the provider before its reply was lost.
        await queueCleanup(tx, operationId);
        await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
        return { refused: textRefused() };
      }
      const { providerRef, signUrl } = created;
      await saveContractLink(tx, current, saved, providerRef, signUrl, actor);
      await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
      return signUrl;
    },
  );
}

async function saveContractLink(
  tx: Tx,
  { id: operationId, expertId, provider }: ProviderOperation,
  { id: contractId, templateVersionId }: Contract,
  esignReference: string,
  url: string,
  actor: ProviderActor,
) {
  await tx
    .update(contracts)
    .set({
      status: 'sent',
      esignProvider: provider,
      esignReference,
      sentAt: await databaseNow(tx),
    })
    .where(eq(contracts.id, contractId));
  await tx
    .update(providerOperations)
    .set({ state: 'open', url })
    .where(eq(providerOperations.id, operationId));
  await recordModuleEvent(tx, events, {
    actor,
    expertId,
    type: 'contract.sent',
    subjectType: 'contract',
    subjectId: contractId,
    payload: { operationId, templateVersionId },
  });
}

/** The expert came back. Asks the provider for the result, and saves the first final one. */
export async function refreshContract(deps: ProviderDeps, expertId: string): Promise<void> {
  const operation = await readAllowedLiveOperation(deps, expertId, 'contract');
  if (operation !== null) {
    await checkContract(deps, operation, { id: expertId, role: 'expert' });
  }
}

type Answer =
  { status: 'sent' | 'declined' } | { status: 'signed'; key: string; size: number; sha256: string };

/** `actor` is null for the sweep, which cannot tell whether the expert came back. */
export async function checkContract(
  deps: ProviderDeps,
  operation: ProviderOperation,
  actor: ProviderActor,
): Promise<void> {
  if (operation.state === 'creating') {
    await openContract(deps, operation, actor);
    return;
  }
  const asked = await readOwnContract(deps.db, operation);
  if (asked?.status !== 'sent' || asked.esignReference === null) return;
  const { esignReference } = asked;
  // This doesn't read terms, so a saved answer can finish even while signing is off.
  checkProvider(deps, operation);
  const fetched = await callProvider(deps.signal, async (signal) => {
    const { status, signedPdfKey } = await deps.ports.esign.getStatus(esignReference);
    return status === 'signed'
      ? { status, pdf: await fetchSignedPdf(deps.ports.blob, signedPdfKey, signal) }
      : { status };
  });
  if (fetched.status === 'sent' && actor === null) return;
  // Still outside any transaction: the first check in a process starts slowly.
  const answer: Answer =
    fetched.status === 'signed'
      ? { status: fetched.status, ...(await checkSignedPdf(fetched.pdf, deps.signal)) }
      : { status: fetched.status };
  const refused = await deps.write((tx) =>
    settleContract(tx, deps, operation, asked, answer, actor),
  );
  if (refused !== null) throw refused;
}

interface SignedPdf {
  key: string;
  body: Buffer;
}

/** Throws unless the final PDF is there. Without it, the contract is not signed. */
async function fetchSignedPdf(
  blob: Pick<BlobStore, 'head' | 'get'>,
  key: string | undefined,
  signal: AbortSignal,
): Promise<SignedPdf> {
  if (key === undefined || !SIGNED_CONTRACT_KEY.test(key)) throw new Error('No signed PDF key');
  const stored = await blob.head(key, signal);
  if (stored?.contentType !== PDF || stored.sizeBytes < 1 || stored.sizeBytes > MAX_PDF_BYTES) {
    throw new Error('The signed PDF is missing or not allowed');
  }
  const body = Buffer.from(await blob.get(key, { maxBytes: stored.sizeBytes, signal }));
  if (body.length !== stored.sizeBytes) throw new Error('The signed PDF is incomplete');
  return { key, body };
}

/** Throws unless it is a valid PDF. Checked in a worker, so it can't hold up other requests. */
async function checkSignedPdf({ key, body }: SignedPdf, signal: AbortSignal) {
  const size = body.length;
  const result = await callProvider(
    signal,
    (limit) => verifyUploadInWorker(body, PDF, size, limit),
    PDF_CHECK_TIMEOUT_MS,
  );
  if (result !== 'valid') throw providerUnavailable(new Error('Not a valid signed PDF'));
  return { key, size, sha256: createHash('sha256').update(body).digest('hex') };
}

/**
 * Saves the provider's answer if the operation and contract are still exactly
 * the ones we asked about. Newer offer terms or text rules never matter here:
 * the provider already has an answer to the text that was sent. Accepted offers
 * save their own terms separately.
 */
async function settleContract(
  tx: Tx,
  deps: ProviderDeps,
  { id: operationId, expertId }: ProviderOperation,
  asked: Contract,
  answer: Answer,
  actor: ProviderActor,
): Promise<AppError | null> {
  const applicationIds = await lockExpertWork(tx, deps.lifecycle, { expertId });
  await checkAccount(tx, expertId);
  const current = await readOperation(tx, operationId);
  if (current?.expertId !== expertId) return null;
  if (!isLive(current.state)) {
    // Their last application closed while they were signing. The signature doesn't count.
    return current.state === 'cancelled' && answer.status === 'signed' ? termsOutOfDate() : null;
  }
  const contract = await readOwnContract(tx, current);
  if (
    contract?.id !== asked.id ||
    contract.status !== 'sent' ||
    contract.esignProvider !== current.provider ||
    contract.esignReference !== asked.esignReference ||
    contract.templateVersionId !== asked.templateVersionId ||
    !isDeepStrictEqual(contract.mergeData, asked.mergeData)
  )
    return null;

  if (answer.status === 'sent') {
    if (actor === null || current.state !== 'open') return null;
    await markHandedIn(tx, operationId);
  } else {
    if (answer.status === 'signed') await saveSigned(tx, contract, answer);
    else await saveDeclined(tx, contract.id);
    await endOperation(tx, operationId, answer.status === 'signed' ? 'approved' : 'rejected');
    // The provider decided this, whoever asked for the result.
    await recordModuleEvent(tx, events, {
      actor: null,
      expertId,
      type: answer.status === 'signed' ? 'contract.signed' : 'contract.declined',
      subjectType: 'contract',
      subjectId: contract.id,
      payload: { operationId, templateVersionId: contract.templateVersionId },
    });
  }
  await advanceAll(tx, deps.lifecycle, expertId, applicationIds);
  return null;
}

/** Saves the PDF and the signature together. The signer's IP address is never saved. */
async function saveSigned(
  tx: Tx,
  contract: Contract,
  { key, size, sha256 }: { key: string; size: number; sha256: string },
) {
  const [taken] = await tx.select({ id: files.id }).from(files).where(eq(files.storageKey, key));
  if (taken !== undefined) throw providerUnavailable();
  const signedAt = await databaseNow(tx);
  const fileId = await saveSignedContractFile(tx, {
    ownerUserId: contract.expertId,
    storageKey: key,
    sizeBytes: size,
    sha256,
    uploadedAt: signedAt,
  });
  await tx
    .update(contracts)
    .set({
      status: 'signed',
      signedAt,
      signedFileId: fileId,
      signedSha256: sha256,
      signerName: readSigner(contract.mergeData).name,
    })
    .where(eq(contracts.id, contract.id));
}

async function saveDeclined(tx: Tx, contractId: string) {
  await tx.update(contracts).set({ status: 'declined' }).where(eq(contracts.id, contractId));
}

/** The caller holds every lock from `lockProviderRows`, and the operation is live. */
export async function voidContractWork(
  tx: Tx,
  operation: ProviderOperation,
  cause: 'application_closed' | 'terms_changed',
): Promise<void> {
  const { id, expertId, contractId } = operation;
  await endOperation(tx, id, 'cancelled');
  await queueCleanup(tx, id);
  if (contractId !== null) await saveVoided(tx, { id: contractId, expertId }, id, cause);
}

/**
 * Voids every unsigned contract. Only for erasure: the caller holds them all,
 * and has already ended their operations.
 */
export async function voidContractsForErasure(
  tx: Tx,
  expertId: string,
  ended: readonly ProviderOperation[],
  recordEvents: RecordEvents,
): Promise<void> {
  const open = await tx
    .select({ id: contracts.id })
    .from(contracts)
    .where(and(eq(contracts.expertId, expertId), inArray(contracts.status, ['draft', 'sent'])))
    .orderBy(contracts.id);
  for (const { id } of open) {
    const operationId = ended.find(({ contractId }) => contractId === id)?.id ?? null;
    await saveVoided(tx, { id, expertId }, operationId, 'expert_erased', recordEvents);
  }
}

/** A signed contract never changes, so only an unsigned one is voided. */
async function saveVoided(
  tx: Tx,
  contract: { id: string; expertId: string },
  operationId: string | null,
  cause: 'application_closed' | 'terms_changed' | 'expert_erased',
  recordEvents: RecordEvents = true,
) {
  const [voided] = await tx
    .update(contracts)
    .set({ status: 'voided', voidedAt: await databaseNow(tx), voidReason: cause })
    .where(
      and(
        eq(contracts.id, contract.id),
        eq(contracts.expertId, contract.expertId),
        inArray(contracts.status, ['draft', 'sent']),
      ),
    )
    .returning({ id: contracts.id });
  if (voided === undefined || !recordEvents) return;
  await recordModuleEvent(tx, events, {
    actor: null,
    expertId: contract.expertId,
    type: 'contract.voided',
    subjectType: 'contract',
    subjectId: contract.id,
    payload: { operationId, cause },
  });
}

/**
 * See `ProviderWork.termsChanged` for the locks the caller needs. Only replaces
 * work that was never sent. A sent contract may already be signed. Without a
 * reader, the terms can't be compared, so it changes nothing.
 */
export async function termsChanged(
  tx: Tx,
  readOfferTerms: ReadOfferTerms | null,
  { expertId }: { expertId: string },
): Promise<boolean> {
  if (readOfferTerms === null) return false;
  await lockProviderRows(tx, expertId);
  const live = await readLiveOperation(tx, expertId, 'contract');
  if (live?.state !== 'creating') return false;
  const saved = await readOwnContract(tx, live);
  if (saved?.status !== 'draft') return false;
  if (hasSameTerms(saved?.mergeData, await readOfferTerms(tx, expertId))) return false;
  await voidContractWork(tx, live, 'terms_changed');
  return true;
}
