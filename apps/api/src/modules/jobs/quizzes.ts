import { assessmentVersions, assessments, type Db, type Tx } from '@aptura/db';
import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';

/** Minutes shown for a quiz with no time limit. */
export const UNTIMED_QUIZ_MINUTES = 15;

export interface AttachableQuiz {
  id: string;
  title: string;
  estimatedMinutes: number;
}

type Reader = Db | Tx;

/** Minutes for each assessment, from its latest published version. Missing means unpublished. */
export async function readPublishedMinutes(
  tx: Reader,
  assessmentIds: readonly string[],
): Promise<Map<string, number>> {
  const minutes = new Map<string, number>();
  if (assessmentIds.length === 0) return minutes;
  const versions = await tx
    .select({
      assessmentId: assessmentVersions.assessmentId,
      timeLimitSeconds: assessmentVersions.timeLimitSeconds,
    })
    .from(assessmentVersions)
    .where(
      and(
        inArray(assessmentVersions.assessmentId, [...assessmentIds]),
        isNotNull(assessmentVersions.publishedAt),
      ),
    )
    .orderBy(desc(assessmentVersions.version));
  for (const { assessmentId, timeLimitSeconds } of versions) {
    if (minutes.has(assessmentId)) continue;
    minutes.set(
      assessmentId,
      timeLimitSeconds === null
        ? UNTIMED_QUIZ_MINUTES
        : Math.max(1, Math.ceil(timeLimitSeconds / 60)),
    );
  }
  return minutes;
}

/**
 * The quizzes ops can put on a job: active, with a published version. This is the one
 * place that finds them. Strand 3's `assessments.ops.listAttachable` can replace it
 * for the picker. Saving and publishing still check every quiz with `lockQuizzes`.
 */
export async function listAttachableQuizzes(tx: Reader): Promise<AttachableQuiz[]> {
  const active = await tx
    .select({ id: assessments.id, title: assessments.title })
    .from(assessments)
    .where(and(eq(assessments.kind, 'quiz'), eq(assessments.status, 'active')))
    .orderBy(asc(assessments.title), asc(assessments.id));
  const minutes = await readPublishedMinutes(
    tx,
    active.map(({ id }) => id),
  );
  return active.flatMap(({ id, title }) => {
    const estimatedMinutes = minutes.get(id);
    return estimatedMinutes === undefined ? [] : [{ id, title, estimatedMinutes }];
  });
}

/**
 * Locks the assessments `FOR SHARE` in ID order, so none can be archived while the job
 * is saved, and returns what the save or publish needs to check.
 */
export async function lockQuizzes(
  tx: Tx,
  assessmentIds: readonly string[],
): Promise<
  Map<
    string,
    { id: string; title: string; kind: string; status: string; estimatedMinutes: number | null }
  >
> {
  const found = new Map<
    string,
    { id: string; title: string; kind: string; status: string; estimatedMinutes: number | null }
  >();
  if (assessmentIds.length === 0) return found;
  const rows = await tx
    .select({
      id: assessments.id,
      title: assessments.title,
      kind: assessments.kind,
      status: assessments.status,
    })
    .from(assessments)
    .where(inArray(assessments.id, [...assessmentIds]))
    .orderBy(asc(assessments.id))
    .for('share');
  const minutes = await readPublishedMinutes(tx, assessmentIds);
  for (const row of rows)
    found.set(row.id, { ...row, estimatedMinutes: minutes.get(row.id) ?? null });
  return found;
}
