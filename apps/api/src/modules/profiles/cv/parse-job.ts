import { createHash, randomInt } from 'node:crypto';
import type { Env } from '@aptura/config';
import {
  cvParses,
  cvWorkGrants,
  expertCvAttachments,
  expertProfiles,
  files,
  lockUserRows,
  newId,
  profileSuggestions,
  users,
  type CvParseFailure,
  type Db,
  type TalentProfileField,
  type Tx,
} from '@aptura/db';
import { BlobNotFoundError, BlobTooLargeError, LlmError, type Ports } from '@aptura/ports';
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { enqueueInTx } from '../../../core/jobs/outbox.js';
import type { AppLogger } from '../../../core/logger.js';
import { retryableTransaction } from '../../../core/transaction.js';
import type { Coverage, ParsedProfile } from '../../../talent/types.js';
import { claudeCvReaderFor, logFallback, type ClaudeCvReader } from './claude.js';
import { ExtractBusyError, extractCvText } from './extract.js';
import { CV_LIMITS } from './limits.js';
import { PARSER_VERSIONS, readClaudeCv, readCv, type CvMode } from './reader.js';

/*
 * Reads one CV. There are three parts, and only the first and last use the
 * database:
 * 1. Claim: under the locks, check that we may read this file. Then save a
 *    lease and a check-up job.
 * 2. Read the file, get its text and make suggestions. No transaction is open.
 * 3. Save: take the same locks and check everything again. Only save if this
 *    attempt still has the lease.
 *
 * Attempts are counted in the database, so another queue message can't add
 * more. Only fixed codes and IDs are ever logged.
 */

export interface CvFile {
  expertId: string;
  fileId: string;
}

export const ATTEMPTS = 3;
const GRANTS_PER_DAY = 10;
/** Longer than a worker job can run (60 seconds). */
const LEASE_SECONDS = 90;
/** After the lease has ended, so a crash can't leave a CV waiting forever. */
const CHECK_SECONDS = 120;
/** Wait longer after each failed attempt. */
const RETRY_SECONDS = [60, 300] as const;
/** When this process is busy reading other files. Spread out, so a burst doesn't return at once. */
const BUSY_SECONDS = { min: 5, max: 20 } as const;
/** For reading the file and its text. With the model's 40 seconds, it's under the job's 60. */
const PREPARE_MS = 12_000;

export interface Claim extends CvFile {
  parseId: string;
  token: string;
  storageKey: string;
  contentType: string;
  sizeBytes: number;
  sha256: string | null;
}

type Outcome =
  | { kind: 'ready'; text: string; coverage: Coverage; profile: ParsedProfile; version: string }
  | { kind: 'failed'; code: CvParseFailure }
  /** Try again. If there are no attempts left, it fails with this code. */
  | { kind: 'retry'; code: CvParseFailure }
  /** This process had no room to read the file. Try again soon; it doesn't use an attempt. */
  | { kind: 'busy' };

/**
 * Locks in the documented order: the expert, their profile, the file, its
 * attachment, then all of the expert's parses by ID. `file` is null unless
 * this is an active expert's newest CV, and the file can still be used.
 */
async function lockCv(tx: Tx, { expertId, fileId }: CvFile) {
  const owner = (await lockUserRows(tx, [expertId], [])).get(expertId.toLowerCase());
  // Nothing may be written about an erased expert.
  if (owner?.role !== 'expert' || owner.anonymizedAt !== null) return null;
  const [account] = await tx
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, expertId));
  const [profile] = await tx
    .select({ cvFileId: expertProfiles.cvFileId, pool: expertProfiles.poolStatus })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId))
    .for('share');
  const [file] = await tx
    .select({
      storageKey: files.storageKey,
      contentType: files.contentType,
      sizeBytes: files.sizeBytes,
      sha256: files.sha256,
    })
    .from(files)
    .where(
      and(
        eq(files.id, fileId),
        eq(files.ownerUserId, expertId),
        eq(files.kind, 'cv'),
        isNotNull(files.checkedAt),
        isNull(files.deletedAt),
      ),
    )
    .for('share');
  const [attached] = await tx
    .select({ at: expertCvAttachments.firstAttachedAt })
    .from(expertCvAttachments)
    .where(and(eq(expertCvAttachments.expertId, expertId), eq(expertCvAttachments.fileId, fileId)))
    .for('share');
  const parses = await tx
    .select({
      id: cvParses.id,
      fileId: cvParses.fileId,
      uploadOrder: cvParses.uploadOrder,
      status: cvParses.status,
      attemptsUsed: cvParses.attemptsUsed,
      attemptsAllowed: cvParses.attemptsAllowed,
      leaseToken: cvParses.leaseToken,
      isLeased: sql<boolean>`coalesce(${cvParses.leaseExpiresAt} > clock_timestamp(), false)`,
      isDue: sql<boolean>`coalesce(${cvParses.nextAttemptAt} <= clock_timestamp(), true)`,
    })
    .from(cvParses)
    .where(eq(cvParses.expertId, expertId))
    .orderBy(asc(cvParses.id))
    .for('update');
  const isCurrent =
    account?.status === 'active' &&
    // The account can be active while the expert is blocked.
    profile?.pool !== 'blocked' &&
    profile?.cvFileId?.toLowerCase() === fileId.toLowerCase() &&
    attached !== undefined;
  return {
    parses,
    parse: parses.find((row) => row.fileId.toLowerCase() === fileId.toLowerCase()),
    isCurrent,
    attachedAt: attached?.at,
    file: isCurrent ? (file ?? null) : null,
  };
}

const released = { leaseToken: null, leaseExpiresAt: null, nextAttemptAt: null } as const;

async function fail(tx: Tx, parseId: string, failureCode: CvParseFailure): Promise<void> {
  await tx
    .update(cvParses)
    .set({ ...released, status: 'failed', failureCode, finishedAt: sql`clock_timestamp()` })
    .where(eq(cvParses.id, parseId));
}

/** Closes everything from the expert's other CVs. The caller must hold the locks. */
async function retireOthers(tx: Tx, expertId: string, parseId: string): Promise<void> {
  const others = and(eq(cvParses.expertId, expertId), ne(cvParses.id, parseId));
  await tx
    .update(cvParses)
    .set({ status: 'superseded' })
    .where(and(others, eq(cvParses.status, 'ready')));
  // `superseded` needs a saved result, and these don't have one.
  await tx
    .update(cvParses)
    .set({
      ...released,
      status: 'failed',
      failureCode: 'unavailable',
      finishedAt: sql`clock_timestamp()`,
    })
    .where(and(others, inArray(cvParses.status, ['queued', 'processing'])));
  await tx
    .update(profileSuggestions)
    .set({ status: 'superseded', decidedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(profileSuggestions.expertId, expertId),
        ne(profileSuggestions.parseId, parseId),
        eq(profileSuggestions.status, 'open'),
      ),
    );
}

/** Takes the lease on this CV, or returns null if there's nothing to do. */
export function claimParse(db: Db, input: CvFile): Promise<Claim | null> {
  const { expertId, fileId } = input;
  return retryableTransaction(db, async (tx) => {
    const locked = await lockCv(tx, input);
    if (locked === null) return null;
    const { parses, isCurrent, attachedAt, file } = locked;
    let { parse } = locked;
    const isOpen = parse?.status === 'queued' || parse?.status === 'processing';
    if (file === null || attachedAt === undefined) {
      // Stop work that isn't allowed now. If it's running, this also ends its lease.
      if (parse !== undefined && isOpen) {
        await fail(tx, parse.id, isCurrent ? 'file_missing' : 'unavailable');
      }
      return null;
    }

    if (parse === undefined) {
      const [used] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(cvWorkGrants)
        .where(
          and(
            eq(cvWorkGrants.expertId, expertId),
            gt(cvWorkGrants.createdAt, sql`clock_timestamp() - interval '24 hours'`),
          ),
        );
      const isOverLimit = (used?.count ?? 0) >= GRANTS_PER_DAY;
      const id = newId();
      const uploadOrder = Math.max(0, ...parses.map((row) => row.uploadOrder)) + 1;
      await tx.insert(cvParses).values({
        id,
        expertId,
        fileId,
        uploadOrder,
        attemptsAllowed: ATTEMPTS,
        acceptedAt: attachedAt,
        ...(isOverLimit
          ? {
              status: 'failed' as const,
              failureCode: 'daily_limit' as const,
              finishedAt: sql`clock_timestamp()`,
            }
          : {}),
      });
      await retireOthers(tx, expertId, id);
      if (isOverLimit) return null;
      await tx.insert(cvWorkGrants).values({ expertId, parseId: id, kind: 'initial' });
      parse = {
        id,
        fileId,
        uploadOrder,
        status: 'queued',
        attemptsUsed: 0,
        attemptsAllowed: ATTEMPTS,
        leaseToken: null,
        isLeased: false,
        isDue: true,
      };
    } else if (!isOpen) {
      return null;
    }

    if (parse.status === 'queued' ? !parse.isDue : parse.isLeased) return null;
    if (parse.attemptsUsed >= parse.attemptsAllowed) {
      await fail(tx, parse.id, 'timeout');
      return null;
    }
    const token = newId();
    const attempt = parse.attemptsUsed + 1;
    await tx
      .update(cvParses)
      .set({
        status: 'processing',
        attemptsUsed: attempt,
        leaseToken: token,
        leaseExpiresAt: sql`clock_timestamp() + make_interval(secs => ${LEASE_SECONDS})`,
        nextAttemptAt: null,
      })
      .where(eq(cvParses.id, parse.id));
    await enqueueInTx(
      tx,
      'profile.parse',
      { expertId, fileId },
      // The token, because a busy attempt is given back and its number used again.
      {
        delaySeconds: CHECK_SECONDS,
        dedupeKey: `profile.parse:${parse.id}:check:${attempt}:${token}`,
      },
    );
    return { expertId, fileId, parseId: parse.id, token, ...file };
  });
}

/** Never throws because of what's in the CV, and never puts any of it in an error. */
async function read(
  { blob, llm }: Pick<Ports, 'blob' | 'llm'>,
  claude: { reader: ClaudeCvReader; log: AppLogger },
  claim: Claim,
  mode: CvMode,
): Promise<Outcome> {
  if (claim.sizeBytes > CV_LIMITS.bytes) return { kind: 'failed', code: 'too_large' };
  const signal = AbortSignal.timeout(PREPARE_MS);
  let bytes: Uint8Array;
  try {
    bytes = await blob.get(claim.storageKey, { maxBytes: claim.sizeBytes, signal });
  } catch (error) {
    if (error instanceof BlobNotFoundError) return { kind: 'failed', code: 'file_missing' };
    if (error instanceof BlobTooLargeError) return { kind: 'failed', code: 'too_large' };
    return { kind: 'retry', code: 'unavailable' };
  }
  // Only read the same bytes that were checked when the file was uploaded.
  if (
    bytes.byteLength !== claim.sizeBytes ||
    (claim.sha256 !== null && createHash('sha256').update(bytes).digest('hex') !== claim.sha256)
  ) {
    return { kind: 'failed', code: 'corrupt' };
  }
  try {
    const extracted = await extractCvText(bytes, claim.contentType, signal);
    if (!extracted.ok) {
      const kind = extracted.code === 'timeout' ? 'retry' : 'failed';
      return { kind, code: extracted.code };
    }
    const { text, coverage } = extracted;
    const { profile, version } =
      mode === 'claude'
        ? await readClaudeCv(
            claude.reader,
            // Only the parse ID and a fixed code. Never the CV, the reply or an error.
            logFallback(claude.log, claim.parseId),
            text,
          )
        : { profile: await readCv(llm, mode, text), version: PARSER_VERSIONS[mode] };
    return { kind: 'ready', text, coverage, profile, version };
  } catch (error) {
    if (error instanceof ExtractBusyError) return { kind: 'busy' };
    const isTemporary =
      signal.aborted ||
      (error instanceof LlmError && error.retryable);
    return { kind: isTemporary ? 'retry' : 'failed', code: 'unavailable' };
  }
}

const FIELDS: readonly (readonly [TalentProfileField, keyof ParsedProfile])[] = [
  ['headline', 'headline'],
  ['summary', 'summary'],
  ['years_experience', 'yearsExperience'],
  ['skills', 'skills'],
  ['domains', 'domains'],
  ['credentials', 'credentials'],
  ['experience', 'experience'],
  ['education', 'education'],
];

/** Saves the outcome, but only if this attempt still has the lease. Says whether it did. */
export function finishParse(db: Db, claim: Claim, outcome: Outcome): Promise<boolean> {
  const { expertId, fileId, parseId, token } = claim;
  return retryableTransaction(db, async (tx) => {
    const locked = await lockCv(tx, claim);
    if (locked === null) return false;
    const { parse, isCurrent, file } = locked;
    if (
      parse?.id !== parseId ||
      parse.status !== 'processing' ||
      parse.leaseToken !== token ||
      !parse.isLeased
    ) {
      return false;
    }
    if (file === null) {
      await fail(tx, parseId, isCurrent ? 'file_missing' : 'unavailable');
      return true;
    }
    if (outcome.kind === 'failed') {
      await fail(tx, parseId, outcome.code);
      return true;
    }
    if (outcome.kind === 'busy') {
      // Give the attempt back: nothing was learned about the file.
      const seconds = randomInt(BUSY_SECONDS.min, BUSY_SECONDS.max + 1);
      await tx
        .update(cvParses)
        .set({
          ...released,
          status: 'queued',
          attemptsUsed: Math.max(0, parse.attemptsUsed - 1),
          nextAttemptAt: sql`now() + make_interval(secs => ${seconds})`,
        })
        .where(eq(cvParses.id, parseId));
      await enqueueInTx(
        tx,
        'profile.parse',
        { expertId, fileId },
        { delaySeconds: seconds, dedupeKey: `profile.parse:${parseId}:busy:${token}` },
      );
      return true;
    }
    if (outcome.kind === 'retry') {
      if (parse.attemptsUsed >= parse.attemptsAllowed) {
        await fail(tx, parseId, outcome.code);
        return true;
      }
      const seconds = RETRY_SECONDS[parse.attemptsUsed - 1] ?? RETRY_SECONDS[1];
      await tx
        .update(cvParses)
        .set({
          ...released,
          status: 'queued',
          // The outbox also counts from `now()`, so the job can't arrive early.
          nextAttemptAt: sql`now() + make_interval(secs => ${seconds})`,
        })
        .where(eq(cvParses.id, parseId));
      await enqueueInTx(
        tx,
        'profile.parse',
        { expertId, fileId },
        {
          delaySeconds: seconds,
          dedupeKey: `profile.parse:${parseId}:retry:${parse.attemptsUsed}`,
        },
      );
      return true;
    }

    const { text, coverage, profile, version } = outcome;
    await tx
      .update(cvParses)
      .set({
        ...released,
        status: 'ready',
        finishedAt: sql`clock_timestamp()`,
        parserVersion: version,
        text,
        truncated: false,
        coverage,
        result: profile,
      })
      .where(eq(cvParses.id, parseId));
    await retireOthers(tx, expertId, parseId);
    const found = FIELDS.filter(([, key]) => {
      const value = profile[key];
      return Array.isArray(value) ? value.length > 0 : value !== null;
    });
    if (found.length > 0) {
      await tx
        .insert(profileSuggestions)
        .values(found.map(([field]) => ({ expertId, parseId, field })));
    }
    return true;
  });
}

/** Handles one `profile.parse` job. It's safe to repeat, and late jobs are harmless. */
export async function parseCv(
  deps: {
    db: Db;
    ports: Pick<Ports, 'blob' | 'llm'>;
    log: AppLogger;
    env?: Pick<Env, 'ANTHROPIC_API_KEY'>;
    /** Tests pass their own. Otherwise there's one for each process. */
    claude?: ClaudeCvReader;
  },
  input: CvFile,
  mode: CvMode,
): Promise<void> {
  const claim = await claimParse(deps.db, input);
  if (claim === null) return;
  const reader = deps.claude ?? claudeCvReaderFor(deps.env ?? { ANTHROPIC_API_KEY: undefined });
  const outcome = await read(deps.ports, { reader, log: deps.log }, claim, mode);
  const saved = await finishParse(deps.db, claim, outcome);
  deps.log.info(
    {
      parseId: claim.parseId,
      outcome: outcome.kind,
      code: outcome.kind === 'failed' || outcome.kind === 'retry' ? outcome.code : undefined,
      saved,
    },
    'cv parse attempt finished',
  );
}
