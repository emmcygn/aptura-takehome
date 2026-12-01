import { expertProfiles, files, type Tx } from '@aptura/db';
import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';

export interface ParsedProfile {
  headline: string;
  summary: string;
  yearsExperience: number;
  /** Lower-case, trimmed and unique. */
  skills: string[];
  domains: string[];
  parsedCv: Record<string, unknown>;
}

/**
 * Saves what was read from a CV. `parsed_cv` belongs to the parser and is
 * replaced. The profile fields belong to the expert: only empty ones are
 * filled, and none once the expert has completed their details, because by
 * then an empty field is their choice.
 *
 * Writes nothing and returns false when the CV no longer counts: it was
 * deleted (which is also what erasing the expert does), it is not this
 * expert's uploaded CV, or a newer one has replaced it.
 */
export async function writeParsedProfile(
  tx: Tx,
  cv: { expertId: string; fileId: string; parsed: ParsedProfile },
): Promise<boolean> {
  // Locked, so the file cannot be deleted until this commits.
  const [file] = await tx
    .select({ id: files.id })
    .from(files)
    .where(
      and(
        eq(files.id, cv.fileId),
        eq(files.ownerUserId, cv.expertId),
        eq(files.kind, 'cv'),
        isNotNull(files.uploadedAt),
        isNull(files.deletedAt),
      ),
    )
    .for('share');
  if (file === undefined) return false;

  const { parsed } = cv;
  const p = expertProfiles;
  const editable = sql`${p.detailsCompletedAt} IS NULL`;
  const tags = (values: string[]) => sql`${sql.param(values)}::text[]`;
  const updated = await tx
    .update(p)
    .set({
      headline: sql`CASE WHEN ${editable} THEN coalesce(${p.headline}, ${parsed.headline}) ELSE ${p.headline} END`,
      summary: sql`CASE WHEN ${editable} THEN coalesce(${p.summary}, ${parsed.summary}) ELSE ${p.summary} END`,
      yearsExperience: sql`CASE WHEN ${editable} THEN coalesce(${p.yearsExperience}, ${parsed.yearsExperience}::smallint) ELSE ${p.yearsExperience} END`,
      skills: sql`CASE WHEN ${editable} AND cardinality(${p.skills}) = 0 THEN ${tags(parsed.skills)} ELSE ${p.skills} END`,
      domains: sql`CASE WHEN ${editable} AND cardinality(${p.domains}) = 0 THEN ${tags(parsed.domains)} ELSE ${p.domains} END`,
      parsedCv: parsed.parsedCv,
      parsedCvAt: sql`now()`,
    })
    .where(and(eq(p.userId, cv.expertId), or(isNull(p.cvFileId), eq(p.cvFileId, cv.fileId))))
    .returning({ userId: p.userId });
  return updated.length > 0;
}
