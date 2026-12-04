import {
  applications,
  expertProfiles,
  jobs,
  projectInvitations,
  projects,
  type Db,
} from '@aptura/db';
import { and, desc, eq, isNull, notExists, or, sql } from 'drizzle-orm';
import { estimateJobMinor } from './pay-estimate.js';
import { visibleDefaultJob, visibleDefaultProject } from './demo-visibility.js';

export type EligibleJobTag = 'invited' | 'open' | 'pool';

/** Published jobs this expert can act on, including their pending project invitations. */
export async function eligibleJobs(db: Db, expertId: string) {
  const [profile] = await db
    .select({
      domains: expertProfiles.domains,
      weeklyHours: expertProfiles.weeklyHoursAvailable,
      detailsCompletedAt: expertProfiles.detailsCompletedAt,
    })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId));
  if (profile === undefined) return { jobs: [] };
  const profileDomains = sql.join(
    profile.domains.map((domain) => sql`${domain}`),
    sql`, `,
  );
  const pendingInvitation = and(
    eq(projectInvitations.projectId, jobs.projectId),
    eq(projectInvitations.expertId, expertId),
    eq(projectInvitations.status, 'pending'),
    sql`${projectInvitations.expiresAt} > now()`,
  );
  const rows = await db
    .select({
      id: jobs.id,
      title: jobs.title,
      projectId: jobs.projectId,
      rateMinMinor: jobs.rateMinMinor,
      rateMaxMinor: jobs.rateMaxMinor,
      rateCurrency: jobs.rateCurrency,
      rateUnit: jobs.rateUnit,
      expectedUnits: jobs.expectedUnits,
      projectEndsOn: projects.endsOn,
      targetPassRatePct: projects.targetPassRatePct,
      invitationId: projectInvitations.id,
      invitationRateMinor: projectInvitations.rateMinor,
      invitationCurrency: projectInvitations.currency,
    })
    .from(jobs)
    .leftJoin(projects, eq(projects.id, jobs.projectId))
    .leftJoin(projectInvitations, pendingInvitation)
    .where(
      and(
        eq(jobs.status, 'published'),
        visibleDefaultJob,
        or(isNull(jobs.projectId), visibleDefaultProject),
        or(isNull(jobs.projectId), eq(projects.status, 'active')),
        or(
          profile.detailsCompletedAt === null ? undefined : sql`cardinality(${jobs.domains}) = 0`,
          profile.detailsCompletedAt === null
            ? undefined
            : sql`${jobs.domains} && ARRAY[${profileDomains}]::text[]`,
          sql`${projectInvitations.id} IS NOT NULL`,
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(applications)
            .where(
              and(
                eq(applications.jobId, jobs.id),
                eq(applications.expertId, expertId),
                sql`${applications.status} <> 'withdrawn'`,
              ),
            ),
        ),
      ),
    )
    .orderBy(desc(sql`${projectInvitations.id} IS NOT NULL`), desc(jobs.publishedAt), desc(jobs.id))
    .limit(20);
  const result = rows.map((row) => {
    const invited = row.invitationId !== null;
    const rateMinor = invited ? row.invitationRateMinor : row.rateMaxMinor;
    const currency = invited ? row.invitationCurrency : row.rateCurrency;
    const estimateMinor = estimateJobMinor({
      rateMinor,
      rateUnit: row.rateUnit,
      expectedUnits: row.expectedUnits,
      weeklyHoursAvailable: profile.weeklyHours,
      projectEndsOn: row.projectEndsOn,
    });
    const tag: EligibleJobTag = invited ? 'invited' : row.projectId === null ? 'pool' : 'open';
    return {
      ...row,
      tag,
      estimateMinor,
      estimateCurrency: estimateMinor === null ? null : currency,
    };
  });
  result.sort((a, b) => {
    if (a.tag === 'invited' && b.tag !== 'invited') return -1;
    if (b.tag === 'invited' && a.tag !== 'invited') return 1;
    return (b.estimateMinor ?? -1) - (a.estimateMinor ?? -1);
  });
  return { jobs: result };
}
