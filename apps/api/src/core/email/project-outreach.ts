import { notifications, type Db, type Tx } from '@aptura/db';
import { and, eq, inArray, sql } from 'drizzle-orm';

/*
 * One outreach per expert per project per 7 days, whichever page sends it.
 *
 * Two ops actions email an expert about a project: the quality re-staff invite
 * (`quality.invite`) and Bring back (`projects.reactivate`). Both pass
 * `outreach: { projectId }` to `sendTemplatedEmail`, which saves this one key on the
 * email row and refuses a second email for the same key inside the window. Callers
 * can also check first, so they can tell ops "Already contacted on <date>" before
 * writing anything else.
 */

export const PROJECT_OUTREACH_WINDOW_DAYS = 7;

/** The one dedupe key both paths share. */
export function projectOutreachKey(projectId: string, expertId: string): string {
  return `project_outreach:${projectId.toLowerCase()}:${expertId.toLowerCase()}`;
}

/*
 * An email counts as contact unless it definitely wasn't sent. A failed email with an
 * unknown outcome may have arrived, so it counts.
 */
const counts = sql`NOT (${notifications.status} = 'failed' AND coalesce(${notifications.lastError}, '') NOT LIKE 'unknown_outcome:%')`;
const inWindow = sql`${notifications.createdAt} > now() - make_interval(days => ${PROJECT_OUTREACH_WINDOW_DAYS})`;

/**
 * Takes the per-key lock for the rest of `tx`, so two sends for the same expert and
 * project can't both pass, then returns when they were last contacted inside the window.
 * `exceptEmailId` leaves out the caller's own email, so a repeat of the same send still
 * finds its row.
 */
export async function claimProjectOutreach(
  tx: Tx,
  target: { projectId: string; expertId: string },
  exceptEmailId?: string,
): Promise<Date | null> {
  const key = projectOutreachKey(target.projectId, target.expertId);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const [row] = await tx
    .select({ at: sql<Date | string | null>`max(${notifications.createdAt})` })
    .from(notifications)
    .where(
      and(
        eq(notifications.recipientUserId, target.expertId.toLowerCase()),
        eq(notifications.channel, 'email'),
        sql`${notifications.data}->>'outreachKey' = ${key}`,
        exceptEmailId === undefined ? undefined : sql`${notifications.id} <> ${exceptEmailId}`,
        inWindow,
        counts,
      ),
    );
  return row?.at == null ? null : new Date(row.at);
}

/** For lists: when each expert was last contacted about this project, inside the window. No lock. */
export async function readProjectOutreach(
  tx: Db | Tx,
  projectId: string,
  expertIds: readonly string[],
): Promise<Map<string, Date>> {
  if (expertIds.length === 0) return new Map();
  const ids = [...new Set(expertIds.map((id) => id.toLowerCase()))];
  const keys = ids.map((id) => projectOutreachKey(projectId, id));
  const rows = await tx
    .select({
      expertId: notifications.recipientUserId,
      at: sql<Date | string>`max(${notifications.createdAt})`,
    })
    .from(notifications)
    .where(
      and(
        inArray(notifications.recipientUserId, ids),
        eq(notifications.channel, 'email'),
        sql`${notifications.data}->>'outreachKey' IN (${sql.join(
          keys.map((key) => sql`${key}`),
          sql`, `,
        )})`,
        inWindow,
        counts,
      ),
    )
    .groupBy(notifications.recipientUserId);
  return new Map(rows.map((row) => [row.expertId, new Date(row.at)]));
}
