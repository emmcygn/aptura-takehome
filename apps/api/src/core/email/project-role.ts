import { type Tx } from '@aptura/db';
import { sql } from 'drizzle-orm';

/*
 * What an email that asks an expert onto a project says about the work, and what it says to
 * someone who has worked with us before. Read from fields that already exist on projects, jobs,
 * assignments and expert profiles. Anything missing is left out, and the template drops the line.
 */

export interface RoleDetails {
  roleTitle?: string;
  roleSummary?: string;
  domains?: string[];
  startsOn?: string;
  endsOn?: string;
}

/** Cuts text to `max` characters at a word boundary, with an ellipsis. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`;
}

const present = (value: string | null | undefined): value is string =>
  typeof value === 'string' && value.trim() !== '';

/** The role title is the project's published job, or its newest job when none is published. */
export async function readRoleDetails(tx: Tx, projectId: string): Promise<RoleDetails> {
  const [row] = await tx.execute<{
    description: string | null;
    required_domains: string[];
    starts_on: string | null;
    ends_on: string | null;
    job_title: string | null;
  }>(sql`
    SELECT p.description, p.required_domains, p.starts_on::text AS starts_on,
      p.ends_on::text AS ends_on,
      (SELECT j.title FROM jobs j WHERE j.project_id = p.id
        ORDER BY (j.status = 'published') DESC, j.created_at DESC, j.id LIMIT 1) AS job_title
    FROM projects p WHERE p.id = ${projectId}`);
  if (row === undefined) return {};
  const domains = row.required_domains.filter(present).slice(0, 6);
  return {
    ...(present(row.job_title) ? { roleTitle: clip(row.job_title, 160) } : {}),
    ...(present(row.description) ? { roleSummary: clip(row.description, 400) } : {}),
    ...(domains.length > 0 ? { domains: domains.map((tag) => clip(tag, 60)) } : {}),
    ...(present(row.starts_on) ? { startsOn: row.starts_on } : {}),
    ...(present(row.ends_on) ? { endsOn: row.ends_on } : {}),
  };
}

export interface ReturningExpert {
  /** Their most recent finished project other than this one. */
  pastProjectName?: string;
  /** Skills and fields they share with this project, most useful first. */
  shared: string[];
}

/** For each expert: their last finished project and what they share with this one. */
export async function readReturningExperts(
  tx: Tx,
  projectId: string,
  expertIds: readonly string[],
): Promise<Map<string, ReturningExpert>> {
  if (expertIds.length === 0) return new Map();
  const rows = await tx.execute<{
    expert_id: string;
    past_project: string | null;
    shared: string[] | null;
  }>(sql`
    SELECT ep.user_id AS expert_id,
      (SELECT p.name FROM project_assignments a JOIN projects p ON p.id = a.project_id
        WHERE a.expert_id = ep.user_id AND a.status = 'completed' AND a.project_id <> pr.id
        ORDER BY coalesce(a.ended_at, a.assigned_at) DESC, a.id LIMIT 1) AS past_project,
      ARRAY(
        SELECT unnest(ep.skills) INTERSECT SELECT unnest(pr.required_skills)
        UNION
        SELECT unnest(ep.domains) INTERSECT SELECT unnest(pr.required_domains)
      ) AS shared
    FROM expert_profiles ep JOIN projects pr ON pr.id = ${projectId}
    WHERE ep.user_id IN (${sql.join(
      expertIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`);
  return new Map(
    rows.map((row) => [
      row.expert_id,
      {
        ...(present(row.past_project) ? { pastProjectName: clip(row.past_project, 160) } : {}),
        shared: (row.shared ?? []).filter(present).sort(),
      },
    ]),
  );
}

/** "Why you" lines for a returning expert, each short enough for the template. */
export function fitReasons(shared: readonly string[], extra: readonly string[] = []): string[] {
  const reasons = [
    ...(shared.length === 0 ? [] : [clip(`you know ${shared.slice(0, 3).join(', ')}`, 160)]),
    ...extra.map((reason) => clip(reason, 160)),
  ];
  return reasons.slice(0, 3);
}
