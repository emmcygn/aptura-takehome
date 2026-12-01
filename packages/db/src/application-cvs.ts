import { and, asc, eq, gt, sql, type SQL } from 'drizzle-orm';
import type { Db, Tx } from './client.js';
import { applications, files, users } from './schema/index.js';

export type ApplicationCv =
  | { applicationId: string; expertId: string; state: 'available'; fileId: string }
  | {
      applicationId: string;
      expertId: string;
      state: 'no_cv' | 'missing' | 'erased';
      fileId: null;
    };

const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Authorization belongs to the caller. This reads attachment state and evidence in one snapshot. */
function selectApplicationCvs(db: Db | Tx, where: SQL | undefined, limit: number) {
  return db
    .select({
      applicationId: applications.id,
      expertId: applications.expertId,
      state: sql<ApplicationCv['state']>`case
        when ${users.anonymizedAt} is not null then 'erased'
        when ${applications.cvFileId} is null then 'no_cv'
        when ${files.kind} = 'cv' and ${files.checkedAt} is not null
          and ${files.deletedAt} is null then 'available'
        else 'missing' end`,
      fileId: applications.cvFileId,
    })
    .from(applications)
    .innerJoin(users, eq(users.id, applications.expertId))
    .leftJoin(
      files,
      and(eq(files.id, applications.cvFileId), eq(files.ownerUserId, applications.expertId)),
    )
    .where(where)
    .orderBy(asc(applications.id))
    .limit(limit);
}

function projectCv(row: Awaited<ReturnType<typeof selectApplicationCvs>>[number]): ApplicationCv {
  const { state, fileId, applicationId, expertId } = row;
  if (state === 'available' && fileId !== null) return { applicationId, expertId, state, fileId };
  return {
    applicationId,
    expertId,
    state: state === 'available' ? 'missing' : state,
    fileId: null,
  };
}

export async function getApplicationCv(
  db: Db | Tx,
  applicationId: string,
): Promise<ApplicationCv | null> {
  if (!idPattern.test(applicationId)) return null;
  const [row] = await selectApplicationCvs(db, eq(applications.id, applicationId), 1);
  return row === undefined ? null : projectCv(row);
}

export async function listApplicationCvs(
  db: Db | Tx,
  input: { afterApplicationId: string | null; limit: number },
): Promise<{ rows: readonly ApplicationCv[]; nextApplicationId: string | null }> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1)
    throw new RangeError('Invalid page size');
  const cursor = input.afterApplicationId;
  if (cursor !== null && !idPattern.test(cursor)) throw new TypeError('Invalid application cursor');
  const limit = Math.min(input.limit, 100);
  const result = await selectApplicationCvs(
    db,
    cursor === null ? undefined : gt(applications.id, cursor),
    limit,
  );
  // A full page may be followed by an empty page. Never fetch an extra row.
  return {
    rows: result.map(projectCv),
    nextApplicationId: result.length === limit ? (result.at(-1)?.applicationId ?? null) : null,
  };
}
