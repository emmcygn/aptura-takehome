import {
  AVAILABILITY_STALE_DAYS,
  expertAvailability,
  expertProfiles,
  lockExpertsForPersonalData,
  type Db,
  type Tx,
} from '@aptura/db';
import { eq, inArray, sql, type SQL, type AnyColumn } from 'drizzle-orm';
import { z } from 'zod';

/*
 * When an expert can work. Hours per week and time zone live on `expert_profiles`;
 * dates and "not available right now" live in `expert_availability`. No row means the
 * expert never said, which counts as available but stale (the home page asks).
 */

export type AvailabilityStatus = 'available' | 'unavailable' | 'outside_window';

export interface Availability {
  weeklyHours: number | null;
  timezone: string | null;
  availableFrom: string | null;
  availableUntil: string | null;
  unavailable: boolean;
  returnsOn: string | null;
  confirmedAt: string | null;
  stale: boolean;
  status: AvailabilityStatus;
}

const day = z.iso.date();

export const availabilityInputSchema = z
  .strictObject({
    weeklyHours: z.number().int().min(0).max(168).nullable(),
    timezone: z.string().trim().min(1).max(64).nullable(),
    availableFrom: day.nullable(),
    availableUntil: day.nullable(),
    unavailable: z.boolean(),
    returnsOn: day.nullable(),
  })
  .refine(
    (v) =>
      v.availableFrom === null || v.availableUntil === null || v.availableUntil >= v.availableFrom,
    {
      message: '"Available until" must be on or after "available from".',
      path: ['availableUntil'],
    },
  );

export type AvailabilityInput = z.infer<typeof availabilityInputSchema>;

const today = (now: Date) => now.toISOString().slice(0, 10);

export function availabilityStatus(
  row: {
    unavailable: boolean;
    returnsOn: string | null;
    availableFrom: string | null;
    availableUntil: string | null;
  },
  now = new Date(),
): AvailabilityStatus {
  const d = today(now);
  // A return date in the past means they are back.
  if (row.unavailable && (row.returnsOn === null || row.returnsOn > d)) return 'unavailable';
  if (row.availableFrom !== null && row.availableFrom > d) return 'outside_window';
  if (row.availableUntil !== null && row.availableUntil < d) return 'outside_window';
  return 'available';
}

type Row = {
  weeklyHours: number | null;
  timezone: string | null;
  availableFrom: string | null;
  availableUntil: string | null;
  unavailable: boolean | null;
  returnsOn: string | null;
  confirmedAt: Date | null;
};

function shape(row: Row, now = new Date()): Availability {
  const unavailable = row.unavailable ?? false;
  const staleBefore = now.getTime() - AVAILABILITY_STALE_DAYS * 86_400_000;
  return {
    weeklyHours: row.weeklyHours,
    timezone: row.timezone,
    availableFrom: row.availableFrom,
    availableUntil: row.availableUntil,
    unavailable,
    returnsOn: row.returnsOn,
    confirmedAt: row.confirmedAt === null ? null : row.confirmedAt.toISOString(),
    stale: row.confirmedAt === null || row.confirmedAt.getTime() < staleBefore,
    status: availabilityStatus({ ...row, unavailable }, now),
  };
}

const columns = {
  expertId: expertProfiles.userId,
  weeklyHours: expertProfiles.weeklyHoursAvailable,
  timezone: expertProfiles.timezone,
  availableFrom: expertAvailability.availableFrom,
  availableUntil: expertAvailability.availableUntil,
  unavailable: expertAvailability.unavailable,
  returnsOn: expertAvailability.returnsOn,
  confirmedAt: expertAvailability.confirmedAt,
};

export async function readAvailabilityMap(
  db: Db | Tx,
  expertIds: readonly string[],
): Promise<Map<string, Availability>> {
  if (expertIds.length === 0) return new Map();
  const rows = await db
    .select(columns)
    .from(expertProfiles)
    .leftJoin(expertAvailability, eq(expertAvailability.expertId, expertProfiles.userId))
    .where(inArray(expertProfiles.userId, [...new Set(expertIds)]));
  return new Map(rows.map((row) => [row.expertId, shape(row)]));
}

export async function readAvailability(db: Db | Tx, expertId: string): Promise<Availability> {
  const map = await readAvailabilityMap(db, [expertId]);
  return (
    map.get(expertId) ??
    shape({
      weeklyHours: null,
      timezone: null,
      availableFrom: null,
      availableUntil: null,
      unavailable: false,
      returnsOn: null,
      confirmedAt: null,
    })
  );
}

export async function saveAvailability(
  db: Db | Tx,
  expertId: string,
  input: AvailabilityInput,
): Promise<Availability> {
  const returnsOn = input.unavailable ? input.returnsOn : null;
  await db.transaction(async (tx) => {
    // Waits for an erasure in progress, like `saveDetails`.
    await lockExpertsForPersonalData(tx, [expertId]);
    await tx
      .update(expertProfiles)
      .set({
        weeklyHoursAvailable: input.weeklyHours,
        timezone: input.timezone,
        updatedAt: sql`now()`,
      })
      .where(eq(expertProfiles.userId, expertId));
    const values = {
      availableFrom: input.availableFrom,
      availableUntil: input.availableUntil,
      unavailable: input.unavailable,
      returnsOn,
      confirmedAt: sql`now()`,
      updatedAt: sql`now()`,
    };
    await tx
      .insert(expertAvailability)
      .values({ expertId, ...values })
      .onConflictDoUpdate({ target: expertAvailability.expertId, set: values });
  });
  return readAvailability(db, expertId);
}

/** "Yes, still right": keeps everything, resets the 30-day check-in clock. */
export async function confirmAvailability(db: Db | Tx, expertId: string): Promise<Availability> {
  await db
    .insert(expertAvailability)
    .values({ expertId })
    .onConflictDoUpdate({
      target: expertAvailability.expertId,
      set: { confirmedAt: sql`now()`, updatedAt: sql`now()` },
    });
  return readAvailability(db, expertId);
}

/**
 * True when the expert said "not available right now" and their return date (if any)
 * is still ahead. For WHERE clauses: ranking and Bring back leave these experts out.
 */
export function isUnavailableSql(expertId: AnyColumn | SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM expert_availability ea WHERE ea.expert_id = ${expertId} AND ea.unavailable AND (ea.returns_on IS NULL OR ea.returns_on > current_date))`;
}
