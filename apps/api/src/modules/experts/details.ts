import {
  events as eventRows,
  expertProfiles,
  files,
  lockExpertsForPersonalData,
  users,
  type Db,
} from '@aptura/db';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';
import type { DetailsInput } from '../../core/expert-details.js';
import { storedDetailsComplete } from '../../core/pipeline/apply-proof.js';

const SAVE_LIMIT: RateLimit = { name: 'experts.save_details', limit: 30, windowSeconds: 15 * 60 };

const accountBlocked = () =>
  new AppError({
    code: 'FORBIDDEN',
    reason: 'account_blocked',
    message:
      'Your account cannot be changed right now. experts@aptura.example is a demo placeholder and is not monitored.',
  });

export interface MyDetails {
  details: { [K in keyof DetailsInput]: DetailsInput[K] | null };
  complete: boolean;
  cv: { state: 'none' | 'ready' | 'unavailable'; fileId: string | null; uploadedAt: Date | null };
}

/** The signed-in expert's own saved details and CV state. Named fields only. */
export async function readMyDetails(db: Db, expertId: string): Promise<MyDetails> {
  const [row] = await db
    .select({
      legalName: expertProfiles.legalName,
      phone: expertProfiles.phone,
      countryCode: expertProfiles.countryCode,
      timezone: expertProfiles.timezone,
      linkedinUrl: expertProfiles.linkedinUrl,
      weeklyHoursAvailable: expertProfiles.weeklyHoursAvailable,
      hourlyRateMinor: expertProfiles.hourlyRateMinor,
      rateCurrency: expertProfiles.rateCurrency,
      detailsCompletedAt: expertProfiles.detailsCompletedAt,
      pointer: expertProfiles.cvFileId,
      cvFileId: files.id,
      cvUploadedAt: files.uploadedAt,
    })
    .from(expertProfiles)
    .leftJoin(
      files,
      and(
        eq(files.id, expertProfiles.cvFileId),
        eq(files.ownerUserId, expertProfiles.userId),
        eq(files.kind, 'cv'),
        isNotNull(files.checkedAt),
        isNull(files.deletedAt),
      ),
    )
    .where(eq(expertProfiles.userId, expertId));
  if (row === undefined) {
    throw new AppError({
      code: 'NOT_FOUND',
      reason: 'not_found',
      message: 'This page is unavailable.',
    });
  }
  const cvState = row.pointer === null ? 'none' : row.cvFileId === null ? 'unavailable' : 'ready';
  return {
    details: {
      legalName: row.legalName,
      phone: row.phone,
      countryCode: row.countryCode,
      timezone: row.timezone,
      linkedinUrl: row.linkedinUrl,
      weeklyHoursAvailable: row.weeklyHoursAvailable,
      hourlyRate:
        row.hourlyRateMinor === null || row.rateCurrency === null
          ? null
          : { minor: row.hourlyRateMinor, currency: row.rateCurrency },
    },
    complete: storedDetailsComplete(row),
    cv: { state: cvState, fileId: row.cvFileId, uploadedAt: row.cvUploadedAt },
  };
}

/** The guided setup's details: the required apply details plus a headline. */
export interface WelcomeDetailsInput {
  legalName: string;
  phone: string | null;
  countryCode: string;
  timezone: string;
  weeklyHoursAvailable: number;
  headline: string;
}

/** Persist that the guided setup was offered, so Home never traps this expert again. */
export async function dismissWelcome(ctx: Pick<Context, 'db' | 'deadline'>, expertId: string) {
  checkRequestDeadline(ctx.deadline);
  await retryableTransaction(ctx.db, async (tx) => {
    await lockExpertsForPersonalData(tx, [expertId]);
    const [existing] = await tx
      .select({ id: eventRows.id })
      .from(eventRows)
      .where(and(eq(eventRows.expertId, expertId), eq(eventRows.type, 'expert.welcome_dismissed')))
      .limit(1);
    if (existing !== undefined) return;
    await recordModuleEvent(tx, events, {
      actor: { id: expertId, role: 'expert' },
      expertId,
      type: 'expert.welcome_dismissed',
      subjectType: 'expert_profile',
      subjectId: expertId,
    });
  }).catch(rethrowDatabaseError);
  return { dismissed: true as const };
}

type ProfileRow = typeof expertProfiles.$inferSelect;
type Columns = Partial<
  Pick<
    ProfileRow,
    | 'legalName'
    | 'phone'
    | 'countryCode'
    | 'timezone'
    | 'linkedinUrl'
    | 'weeklyHoursAvailable'
    | 'hourlyRateMinor'
    | 'rateCurrency'
    | 'headline'
  >
>;

/**
 * Replaces the expert's whole details form. Locks the expert (`FOR UPDATE`, which also
 * refuses an erased account), then their profile, and checks the account again. A save
 * that changes nothing writes nothing and records no event.
 */
export function saveDetails(
  ctx: Pick<Context, 'db' | 'env' | 'deadline'>,
  expertId: string,
  input: DetailsInput,
): Promise<{ complete: true }> {
  return writeDetails(ctx, expertId, {
    legalName: input.legalName,
    phone: input.phone,
    countryCode: input.countryCode,
    timezone: input.timezone,
    linkedinUrl: input.linkedinUrl,
    weeklyHoursAvailable: input.weeklyHoursAvailable,
    hourlyRateMinor: input.hourlyRate?.minor ?? null,
    rateCurrency: input.hourlyRate?.currency ?? null,
  });
}

/**
 * The guided setup's save. Same locks, checks and event as `saveDetails`. The LinkedIn link and
 * rate are optional and not asked for here, so whatever is saved for them is kept.
 */
export function saveWelcomeDetails(
  ctx: Pick<Context, 'db' | 'env' | 'deadline'>,
  expertId: string,
  input: WelcomeDetailsInput,
): Promise<{ complete: true }> {
  return writeDetails(ctx, expertId, {
    legalName: input.legalName,
    phone: input.phone,
    countryCode: input.countryCode,
    timezone: input.timezone,
    weeklyHoursAvailable: input.weeklyHoursAvailable,
    headline: input.headline,
  });
}

async function writeDetails(
  ctx: Pick<Context, 'db' | 'env' | 'deadline'>,
  expertId: string,
  next: Columns,
): Promise<{ complete: true }> {
  await consumeRateLimit(ctx, SAVE_LIMIT, [expertId]);
  checkRequestDeadline(ctx.deadline);
  await retryableTransaction(ctx.db, async (tx) => {
    await lockExpertsForPersonalData(tx, [expertId]);
    const [account] = await tx
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, expertId));
    const [profile] = await tx
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expertId))
      .for('no key update');
    if (profile === undefined) {
      throw new AppError({
        code: 'NOT_FOUND',
        reason: 'not_found',
        message: 'This page is unavailable.',
      });
    }
    if (account?.status !== 'active' || profile.poolStatus === 'blocked') throw accountBlocked();

    const unchanged = (Object.keys(next) as (keyof Columns)[]).every(
      (column) => profile[column] === next[column],
    );
    if (unchanged && profile.detailsCompletedAt !== null) return;

    const firstCompletion = profile.detailsCompletedAt === null;
    await tx
      .update(expertProfiles)
      .set({
        ...next,
        ...(firstCompletion ? { detailsCompletedAt: sql`clock_timestamp()` } : {}),
      })
      .where(eq(expertProfiles.userId, expertId));
    await recordModuleEvent(tx, events, {
      actor: { id: expertId, role: 'expert' },
      expertId,
      type: 'expert.details_updated',
      subjectType: 'expert_profile',
      subjectId: expertId,
      payload: { firstCompletion },
    });
    checkRequestDeadline(ctx.deadline);
  }).catch(rethrowDatabaseError);
  return { complete: true };
}
