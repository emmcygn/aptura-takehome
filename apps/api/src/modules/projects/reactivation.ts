import type { Db } from '@aptura/db';
import { sql } from 'drizzle-orm';
import { readProjectOutreach } from '../../core/email/project-outreach.js';
import type { Context } from '../../context.js';
import { sendInvitations, type InviteOutcome, type Pay } from './invitations.js';
import { readQualityTiers, type QualityTierName } from './quality-adapter.js';

type ServiceContext = Pick<Context, 'db' | 'env' | 'deadline' | 'seams'>;

export interface DormantExpert {
  expertId: string;
  name: string;
  lastProjectName: string | null;
  lastActiveAt: Date;
  completedStints: number;
  /** Best passing quiz score, 0 to 100. */
  bestQuizScore: number | null;
  /** Null until the quality module has reviewed their work. */
  tier: QualityTierName | null;
  /** The assignment whose quality review gave the tier; ops opens it at `/quality/reviews/:id`. */
  qualityReviewId: string | null;
  /** Skills or fields they share with the chosen project. Null when no project is chosen. */
  matchCount: number | null;
  pendingInvite: boolean;
  /** When either Bring back or the re-staff list emailed them about the chosen project, in the last 7 days. */
  contactedAt: Date | null;
}

const TIER_RANK: Record<QualityTierName, number> = {
  restaff_priority: 0,
  eligible: 1,
  provisional: 2,
  needs_review: 3,
  do_not_restaff: 4,
};

interface Row extends Record<string, unknown> {
  expert_id: string;
  full_name: string;
  last_active: Date;
  completed: number;
  last_project: string | null;
  quiz: string | number | null;
  matches: number | null;
  pending: boolean;
}

/**
 * Experts who worked well with us before and have not been on a project for `inactiveDays`.
 * "Well" means at least one finished stint and no removal. A quality tier, when there is one,
 * ranks the list, and `do_not_restaff` keeps someone off it.
 */
export async function listDormantExperts(
  db: Db,
  { inactiveDays, projectId }: { inactiveDays: number; projectId?: string | undefined },
): Promise<{ experts: DormantExpert[] }> {
  const rows = await db.execute<Row>(sql`
    SELECT u.id AS expert_id, u.full_name,
      max(coalesce(a.ended_at, a.assigned_at)) AS last_active,
      (count(*) FILTER (WHERE a.status = 'completed'))::int AS completed,
      (SELECT p.name FROM project_assignments a2 JOIN projects p ON p.id = a2.project_id
        WHERE a2.expert_id = u.id AND a2.status = 'completed'
        ORDER BY coalesce(a2.ended_at, a2.assigned_at) DESC LIMIT 1) AS last_project,
      (SELECT max(s.score) FROM application_steps s JOIN applications ap ON ap.id = s.application_id
        WHERE ap.expert_id = u.id AND s.status = 'passed') AS quiz,
      ${
        projectId === undefined
          ? sql`NULL::int`
          : sql`(SELECT count(*)::int FROM (
              SELECT unnest(ep.skills) AS tag INTERSECT SELECT unnest(pr.required_skills)
              UNION ALL
              SELECT unnest(ep.domains) INTERSECT SELECT unnest(pr.required_domains)) m)`
      } AS matches,
      ${
        projectId === undefined
          ? sql`false`
          : sql`EXISTS (SELECT 1 FROM project_invitations i WHERE i.expert_id = u.id
              AND i.project_id = ${projectId} AND i.status = 'pending' AND i.expires_at > now())`
      } AS pending
    FROM users u
    JOIN expert_profiles ep ON ep.user_id = u.id
    JOIN project_assignments a ON a.expert_id = u.id
    ${projectId === undefined ? sql`` : sql`JOIN projects pr ON pr.id = ${projectId}`}
    WHERE u.status = 'active' AND u.anonymized_at IS NULL AND ep.pool_status = 'active'
    GROUP BY u.id, u.full_name, ep.skills, ep.domains${projectId === undefined ? sql`` : sql`, pr.required_skills, pr.required_domains`}
    HAVING count(*) FILTER (WHERE a.status = 'completed') >= 1
      AND count(*) FILTER (WHERE a.status = 'active') = 0
      AND count(*) FILTER (WHERE a.status = 'removed') = 0
      AND max(coalesce(a.ended_at, a.assigned_at)) <= now() - make_interval(days => ${inactiveDays})
    LIMIT 200
  `);
  const list = [...rows];
  const tiers = await readQualityTiers(
    db,
    list.map((row) => row.expert_id),
  );
  const contacted =
    projectId === undefined
      ? new Map<string, Date>()
      : await readProjectOutreach(
          db,
          projectId,
          list.map((row) => row.expert_id),
        );
  const experts = list
    .map((row): DormantExpert => ({
      expertId: row.expert_id,
      name: row.full_name,
      lastProjectName: row.last_project,
      lastActiveAt: new Date(row.last_active),
      completedStints: row.completed,
      bestQuizScore: row.quiz === null ? null : Number(row.quiz),
      tier: tiers.get(row.expert_id)?.tier ?? null,
      qualityReviewId: tiers.get(row.expert_id)?.assignmentId ?? null,
      matchCount: row.matches,
      pendingInvite: row.pending,
      contactedAt: contacted.get(row.expert_id) ?? null,
    }))
    .filter((expert) => expert.tier !== 'do_not_restaff')
    .sort(
      (a, b) =>
        (a.tier === null ? 2 : TIER_RANK[a.tier]) - (b.tier === null ? 2 : TIER_RANK[b.tier]) ||
        (b.matchCount ?? 0) - (a.matchCount ?? 0) ||
        (b.bestQuizScore ?? 0) - (a.bestQuizScore ?? 0) ||
        a.lastActiveAt.getTime() - b.lastActiveAt.getTime() ||
        a.expertId.localeCompare(b.expertId),
    );
  return { experts };
}

/** Sends the reactivation email to the chosen people, and only if they are still on the list. */
export async function reactivateExperts(
  ctx: ServiceContext,
  actorId: string,
  input: {
    projectId: string;
    expertIds: readonly string[];
    pay: Pay;
    inactiveDays: number;
    idempotencyKey: string;
  },
): Promise<{ outcomes: InviteOutcome[] }> {
  const { experts } = await listDormantExperts(ctx.db, {
    inactiveDays: input.inactiveDays,
    projectId: input.projectId,
  });
  const eligible = new Map(experts.map((expert) => [expert.expertId, expert]));
  const wanted = [...new Set(input.expertIds)];
  const allowed = wanted.filter((id) => eligible.has(id));
  if (allowed.length === 0 && wanted.length > 0) {
    return { outcomes: wanted.map((expertId) => ({ expertId, result: 'not_eligible' as const })) };
  }
  const past = new Map<string, string>();
  for (const id of allowed) {
    const name = eligible.get(id)?.lastProjectName;
    if (name !== null && name !== undefined) past.set(id, name);
  }
  const sent = await sendInvitations(ctx, actorId, {
    projectId: input.projectId,
    expertIds: allowed,
    pay: input.pay,
    message: null,
    idempotencyKey: input.idempotencyKey,
    kind: 'reactivation',
    pastProjects: past,
  });
  const skipped = wanted
    .filter((id) => !eligible.has(id))
    .map((expertId) => ({ expertId, result: 'not_eligible' as const }));
  return { outcomes: [...sent.outcomes, ...skipped] };
}

export interface ReactivationReport {
  sent: number;
  opened: number;
  accepted: number;
  reApplied: number;
  rows: {
    invitationId: string;
    expertName: string;
    projectName: string;
    sentAt: Date;
    opened: boolean;
    status: string;
    reApplied: boolean;
  }[];
}

/** What happened to every reactivation email: sent, link opened, accepted, applied again. */
export async function readReactivationReport(
  db: Db,
  projectId?: string,
): Promise<ReactivationReport> {
  const rows = await db.execute<{
    id: string;
    full_name: string;
    project_name: string;
    created_at: Date;
    opened: boolean;
    status: string;
    re_applied: boolean;
  }>(sql`
    SELECT i.id, u.full_name, p.name AS project_name, i.created_at,
      EXISTS (SELECT 1 FROM events o WHERE o.type = 'project_invitation.opened' AND o.subject_id = i.id) AS opened,
      CASE WHEN i.status = 'pending' AND i.expires_at <= now() THEN 'expired' ELSE i.status END AS status,
      EXISTS (SELECT 1 FROM applications ap JOIN jobs j ON j.id = ap.job_id
        WHERE ap.expert_id = i.expert_id AND j.project_id = i.project_id AND ap.created_at >= i.created_at) AS re_applied
    FROM project_invitations i
    JOIN users u ON u.id = i.expert_id
    JOIN projects p ON p.id = i.project_id
    JOIN events s ON s.type = 'project_invitation.sent' AND s.subject_id = i.id
      AND s.payload->>'kind' = 'reactivation'
    ${projectId === undefined ? sql`` : sql`WHERE i.project_id = ${projectId}`}
    ORDER BY i.created_at DESC, i.id DESC
    LIMIT 200
  `);
  const list = [...rows].map((row) => ({
    invitationId: row.id,
    expertName: row.full_name,
    projectName: row.project_name,
    sentAt: new Date(row.created_at),
    opened: row.opened,
    status: row.status,
    reApplied: row.re_applied,
  }));
  return {
    sent: list.length,
    opened: list.filter((row) => row.opened).length,
    accepted: list.filter((row) => row.status === 'accepted').length,
    reApplied: list.filter((row) => row.reApplied).length,
    rows: list,
  };
}
