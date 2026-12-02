import { sql } from 'drizzle-orm';
import type { Tx } from './client.js';
import type { QualityTier } from './schema/quality.js';

/** An expert's tier in force, from their most recent reviewed assignment. */
export interface ExpertQualityTier {
  expertId: string;
  assignmentId: string;
  projectId: string;
  projectName: string;
  /** After a person's override, and always `do_not_restaff` with a compliance breach. */
  tier: QualityTier;
  composite: number;
  bandLow: number;
  bandHigh: number;
  /** Tasks handed in on that assignment. */
  tasks: number;
}

/**
 * The tier in force for each expert, read from their newest reviewed
 * assignment (by end date, then start date). Matching, search and the
 * quality module all use this one reading, so they never disagree. Ops only:
 * never return it to an expert.
 */
export async function readExpertQualityTiers(
  tx: Tx,
  expertIds: readonly string[] | null,
): Promise<Map<string, ExpertQualityTier>> {
  if (expertIds !== null && expertIds.length === 0) return new Map();
  const filter =
    expertIds === null
      ? sql``
      : sql`AND pa.expert_id IN (${sql.join(
          expertIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`;
  const rows = await tx.execute<{
    expert_id: string;
    assignment_id: string;
    project_id: string;
    project_name: string;
    tier: QualityTier;
    composite: string;
    band_low: string;
    band_high: string;
    tasks: number | null;
  }>(sql`
    SELECT DISTINCT ON (pa.expert_id)
           pa.expert_id, pa.id AS assignment_id, p.id AS project_id, p.name AS project_name,
           CASE WHEN r.compliance_breach THEN 'do_not_restaff'
                ELSE coalesce(r.human_override_tier, r.tier) END AS tier,
           r.composite::text AS composite, r.band_low::text AS band_low,
           r.band_high::text AS band_high,
           (r.metrics->>'submitted')::int AS tasks
    FROM assignment_quality_reviews r
    JOIN project_assignments pa ON pa.id = r.assignment_id
    JOIN projects p ON p.id = pa.project_id
    WHERE TRUE ${filter}
    ORDER BY pa.expert_id, coalesce(pa.ended_at, pa.assigned_at) DESC, pa.assigned_at DESC, pa.id DESC
  `);
  return new Map(
    rows.map((row) => [
      row.expert_id,
      {
        expertId: row.expert_id,
        assignmentId: row.assignment_id,
        projectId: row.project_id,
        projectName: row.project_name,
        tier: row.tier,
        composite: Number(row.composite),
        bandLow: Number(row.band_low),
        bandHigh: Number(row.band_high),
        tasks: row.tasks ?? 0,
      },
    ]),
  );
}
