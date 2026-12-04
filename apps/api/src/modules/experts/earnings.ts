import {
  applications,
  expertInvoices,
  expertProfiles,
  jobs,
  offers,
  payouts,
  projectAssignments,
  projectAssignmentTerms,
  projectInvitations,
  projects,
  type Db,
} from '@aptura/db';
import { and, eq, inArray, notExists, sql } from 'drizzle-orm';
import { eligibleJobs } from '../../core/eligible-jobs.js';
import { estimateJobMinor } from '../../core/pay-estimate.js';

export interface CurrencyTotal {
  currency: string;
  minor: number;
}

export const groupCurrencyTotals = (
  rows: readonly { currency: string; minor: number }[],
): CurrencyTotal[] => {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.currency, (totals.get(row.currency) ?? 0) + row.minor);
  return [...totals]
    .map(([currency, minor]) => ({ currency, minor }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
};

export async function readMyEarnings(db: Db, expertId: string) {
  const invoiceRows = await db
    .select({
      currency: expertInvoices.currency,
      minor: expertInvoices.totalMinor,
      status: expertInvoices.status,
      payoutStatus: payouts.status,
    })
    .from(expertInvoices)
    .leftJoin(payouts, eq(payouts.invoiceId, expertInvoices.id))
    .where(eq(expertInvoices.expertUserId, expertId));
  const primaryCurrency =
    [
      ...invoiceRows.reduce(
        (m, r) => m.set(r.currency, (m.get(r.currency) ?? 0) + 1),
        new Map<string, number>(),
      ),
    ].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? 'GBP';

  const eligible = (await eligibleJobs(db, expertId)).jobs;
  const [profile] = await db
    .select({ weeklyHours: expertProfiles.weeklyHoursAvailable })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId));
  const inFlight = await db
    .selectDistinct({
      job: jobs,
      projectEndsOn: projects.endsOn,
      offerRate: offers.rateMinor,
      offerCurrency: offers.currency,
    })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .leftJoin(projects, eq(projects.id, jobs.projectId))
    .leftJoin(
      offers,
      and(eq(offers.applicationId, applications.id), inArray(offers.status, ['sent', 'accepted'])),
    )
    .where(
      and(
        eq(applications.expertId, expertId),
        inArray(applications.status, [
          'submitted',
          'in_assessment',
          'passed',
          'offered',
          'onboarding',
          'ready',
        ]),
      ),
    );
  const accepted = await db
    .select({
      job: jobs,
      projectEndsOn: projects.endsOn,
      rate: projectInvitations.rateMinor,
      currency: projectInvitations.currency,
    })
    .from(projectInvitations)
    .innerJoin(jobs, eq(jobs.projectId, projectInvitations.projectId))
    .innerJoin(projects, eq(projects.id, jobs.projectId))
    .where(
      and(eq(projectInvitations.expertId, expertId), eq(projectInvitations.status, 'accepted')),
    );
  const staffed = await db
    .select({
      job: jobs,
      projectEndsOn: projects.endsOn,
      rate: projectAssignmentTerms.rateMinor,
      currency: projectAssignmentTerms.currency,
    })
    .from(projectAssignments)
    .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
    .innerJoin(jobs, eq(jobs.projectId, projectAssignments.projectId))
    .leftJoin(
      projectAssignmentTerms,
      eq(projectAssignmentTerms.assignmentId, projectAssignments.id),
    )
    .where(
      and(
        eq(projectAssignments.expertId, expertId),
        eq(projectAssignments.status, 'active'),
        notExists(
          db
            .select({ one: sql`1` })
            .from(expertInvoices)
            .where(eq(expertInvoices.assignmentId, projectAssignments.id)),
        ),
      ),
    );

  type Breakdown = {
    jobId: string;
    title: string;
    status: string;
    currency: string | null;
    rateMinor: number | null;
    rateUnit: string | null;
    expectedUnits: number | null;
    estimateMinor: number | null;
    targetPassRatePct: number | null;
  };
  const byId = new Map<string, Breakdown>();
  for (const row of eligible)
    byId.set(row.id, {
      jobId: row.id,
      title: row.title,
      status: row.tag,
      currency: row.estimateCurrency,
      rateMinor: row.invitationId === null ? row.rateMaxMinor : row.invitationRateMinor,
      rateUnit: row.rateUnit,
      expectedUnits: row.expectedUnits,
      estimateMinor: row.estimateMinor,
      targetPassRatePct: row.targetPassRatePct,
    });
  const add = (
    job: typeof jobs.$inferSelect,
    ends: string | null,
    rate: number | null,
    currency: string | null,
    status: string,
  ) => {
    if (byId.has(job.id)) return;
    const ownRate = rate ?? job.rateMaxMinor;
    const estimateMinor = estimateJobMinor({
      rateMinor: ownRate,
      rateUnit: job.rateUnit,
      expectedUnits: job.expectedUnits,
      weeklyHoursAvailable: profile?.weeklyHours ?? null,
      projectEndsOn: ends,
    });
    byId.set(job.id, {
      jobId: job.id,
      title: job.title,
      status,
      currency: estimateMinor === null ? null : (currency ?? job.rateCurrency),
      rateMinor: ownRate,
      rateUnit: job.rateUnit,
      expectedUnits: job.expectedUnits,
      estimateMinor,
      targetPassRatePct: null,
    });
  };
  for (const row of inFlight)
    add(row.job, row.projectEndsOn, row.offerRate, row.offerCurrency, 'in_flight');
  for (const row of accepted) add(row.job, row.projectEndsOn, row.rate, row.currency, 'invited');
  for (const row of staffed) add(row.job, row.projectEndsOn, row.rate, row.currency, 'staffed');
  const breakdown = [...byId.values()];
  return {
    earned: groupCurrencyTotals(
      invoiceRows
        .filter((r) => r.status === 'paid' && r.payoutStatus === 'paid')
        .map((r) => ({ currency: r.currency, minor: r.minor })),
    ),
    onTheWay: groupCurrencyTotals(
      invoiceRows
        .filter(
          (r) => r.status === 'issued' && ['queued', 'processing'].includes(r.payoutStatus ?? ''),
        )
        .map((r) => ({ currency: r.currency, minor: r.minor })),
    ),
    needsAttention: groupCurrencyTotals(
      invoiceRows
        .filter(
          (r) => r.status === 'issued' && ['returned', 'failed'].includes(r.payoutStatus ?? ''),
        )
        .map((r) => ({ currency: r.currency, minor: r.minor })),
    ),
    potential: groupCurrencyTotals(
      breakdown.flatMap((r) =>
        r.estimateMinor === null || r.currency === null
          ? []
          : [{ currency: r.currency, minor: r.estimateMinor }],
      ),
    ),
    breakdown,
    primaryCurrency,
  };
}
