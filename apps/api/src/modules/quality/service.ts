import {
  assignmentQualityReviews,
  assignmentWorkSamples,
  lockExpertsForPersonalData,
  notifications,
  projectAssignments,
  projects,
  readExpertQualityTiers,
  users,
  type QualityReasonCode,
  type QualityTier,
  type Tx,
} from '@aptura/db';
import {
  cohensKappa,
  DIMENSION_LABELS,
  effectiveTier,
  judgeTrust,
  pastPerformanceReason,
  QUALITY_DIMENSIONS,
  QUALITY_TIER_ORDER,
  REASON_LABELS,
  TIER_LABELS,
  type DimensionScore,
} from '@aptura/domain';
import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { readProjectOutreach } from '../../core/email/project-outreach.js';
import {
  fitReasons,
  readReturningExperts,
  readRoleDetails,
} from '../../core/email/project-role.js';
import { emailIdFor, sendTemplatedEmail } from '../../core/email/send-templated-email.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { retryableTransaction } from '../../core/transaction.js';
import { overallScore } from './assessor.js';
import { events } from './events.js';
import { loadProjectQualityData, recomputeReviews, type ReviewMetrics } from './review.js';

type Deps = Pick<Context, 'db'>;

/** Whether the email with this dedupe key was already queued (the shared layer's row ID). */
async function alreadySent(tx: Tx, userId: string, dedupeKey: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        eq(notifications.id, emailIdFor(dedupeKey)),
        eq(notifications.recipientUserId, userId),
        eq(notifications.channel, 'email'),
      ),
    );
  return row !== undefined;
}

const readOnly = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

const notFound = () =>
  new AppError({ code: 'NOT_FOUND', reason: 'not_found', message: 'We couldn’t find that.' });

function tierView(tier: QualityTier) {
  return { tier, label: TIER_LABELS[tier] };
}

function reasonsView(codes: readonly string[]) {
  return codes.map((code) => ({
    code,
    label: REASON_LABELS[code as QualityReasonCode] ?? code,
  }));
}

/* ---- Roster ----------------------------------------------------------- */

export interface RosterRow {
  assignmentId: string;
  expertId: string;
  expertName: string;
  projectId: string;
  projectName: string;
  tier: ReturnType<typeof tierView>;
  overridden: boolean;
  composite: number;
  bandLow: number;
  bandHigh: number;
  n: number;
  activeDays: number;
  joinedLate: boolean;
  reasons: ReturnType<typeof reasonsView>;
}

export async function listRoster(
  { db }: Deps,
  filter: { projectId?: string | undefined; tier?: QualityTier | undefined },
) {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        assignmentId: assignmentQualityReviews.assignmentId,
        expertId: projectAssignments.expertId,
        expertName: users.fullName,
        projectId: projects.id,
        projectName: projects.name,
        tier: assignmentQualityReviews.tier,
        override: assignmentQualityReviews.humanOverrideTier,
        breach: assignmentQualityReviews.complianceBreach,
        composite: assignmentQualityReviews.composite,
        bandLow: assignmentQualityReviews.bandLow,
        bandHigh: assignmentQualityReviews.bandHigh,
        metrics: assignmentQualityReviews.metrics,
        reasonCodes: assignmentQualityReviews.reasonCodes,
      })
      .from(assignmentQualityReviews)
      .innerJoin(
        projectAssignments,
        eq(projectAssignments.id, assignmentQualityReviews.assignmentId),
      )
      .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
      .innerJoin(users, eq(users.id, projectAssignments.expertId))
      .where(
        and(
          isNull(users.anonymizedAt),
          filter.projectId === undefined ? undefined : eq(projects.id, filter.projectId),
        ),
      )
      .orderBy(asc(projects.name), desc(assignmentQualityReviews.composite))
      .limit(500);
    const roster: RosterRow[] = rows.map((row) => {
      const metrics = row.metrics as ReviewMetrics;
      return {
        assignmentId: row.assignmentId,
        expertId: row.expertId,
        expertName: row.expertName,
        projectId: row.projectId,
        projectName: row.projectName,
        tier: tierView(effectiveTier(row.tier, row.override, row.breach)),
        overridden: row.override !== null,
        composite: row.composite,
        bandLow: row.bandLow,
        bandHigh: row.bandHigh,
        n: metrics.submitted ?? 0,
        activeDays: metrics.activeDays ?? 0,
        joinedLate: metrics.joinedLate === true,
        reasons: reasonsView(row.reasonCodes),
      };
    });
    const projectsWithReviews = [
      ...new Map(
        roster.map((row) => [row.projectId, { id: row.projectId, name: row.projectName }]),
      ).values(),
    ];
    const counts = Object.fromEntries(
      QUALITY_TIER_ORDER.map((tier) => [
        tier,
        roster.filter((row) => row.tier.tier === tier).length,
      ]),
    ) as Record<QualityTier, number>;
    return {
      rows:
        filter.tier === undefined ? roster : roster.filter((row) => row.tier.tier === filter.tier),
      counts,
      projects: projectsWithReviews,
      tiers: QUALITY_TIER_ORDER.map((tier) => tierView(tier)),
    };
  }, readOnly);
}

/* ---- Drill-in --------------------------------------------------------- */

export async function readReview({ db }: Deps, assignmentId: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        assignmentId: assignmentQualityReviews.assignmentId,
        expertId: projectAssignments.expertId,
        expertName: users.fullName,
        projectId: projectAssignments.projectId,
        assignedAt: projectAssignments.assignedAt,
        endedAt: projectAssignments.endedAt,
        review: assignmentQualityReviews,
      })
      .from(assignmentQualityReviews)
      .innerJoin(
        projectAssignments,
        eq(projectAssignments.id, assignmentQualityReviews.assignmentId),
      )
      .innerJoin(users, eq(users.id, projectAssignments.expertId))
      .where(
        and(eq(assignmentQualityReviews.assignmentId, assignmentId), isNull(users.anonymizedAt)),
      );
    if (row === undefined) throw notFound();
    const data = await loadProjectQualityData(tx, row.projectId);
    if (data === null) throw notFound();
    const { review } = row;
    const metrics = review.metrics as ReviewMetrics;
    const dimensions = review.dimensionScores as Record<string, DimensionScore>;
    const samples = (data.samples.get(assignmentId) ?? []).map((sample) => ({
      id: sample.id,
      taskRef: sample.taskRef,
      submittedAt: sample.submittedAt?.toISOString() ?? null,
      abandoned: sample.abandoned,
      goldCorrect: sample.goldCorrect,
      reviewerScore: sample.reviewerScore,
      aiScore: sample.ai === null ? null : Math.round(overallScore(sample.ai.scores) * 10) / 10,
      aiPass: sample.ai?.pass ?? null,
      aiFlags: sample.ai?.flags ?? [],
    }));
    const outputs = await tx
      .select({ id: assignmentWorkSamples.id, outputText: assignmentWorkSamples.outputText })
      .from(assignmentWorkSamples)
      .where(eq(assignmentWorkSamples.assignmentId, assignmentId));
    const textById = new Map(outputs.map(({ id, outputText }) => [id, outputText]));

    // Judge-human agreement on the whole project: AI pass against human score ≥ 3.
    const pairs = [...data.samples.values()]
      .flat()
      .flatMap(({ ai, reviewerScore }) =>
        ai === null || reviewerScore === null ? [] : [{ a: ai.pass, b: reviewerScore >= 3 }],
      );
    const kappa = cohensKappa(pairs);
    const trust = judgeTrust(kappa.kappa, kappa.n);
    const tier = effectiveTier(review.tier, review.humanOverrideTier, review.complianceBreach);
    return {
      assignmentId,
      expertId: row.expertId,
      expertName: row.expertName,
      projectId: data.projectId,
      projectName: data.projectName,
      assignedAt: row.assignedAt.toISOString(),
      endedAt: row.endedAt?.toISOString() ?? null,
      tier: tierView(tier),
      computedTier: tierView(review.tier),
      override:
        review.humanOverrideTier === null
          ? null
          : {
              tier: tierView(review.humanOverrideTier),
              reason: review.overrideReason,
              at: review.overrideAt?.toISOString() ?? null,
            },
      complianceBreach: review.complianceBreach,
      composite: review.composite,
      bandLow: review.bandLow,
      bandHigh: review.bandHigh,
      decidedBy: metrics.decidedBy,
      metrics,
      reasons: reasonsView(review.reasonCodes),
      dimensions: QUALITY_DIMENSIONS.map((key) => ({
        key,
        label: DIMENSION_LABELS[key],
        ...(dimensions[key] ?? { observed: null, shrunk: 0, low: 0, high: 0, n: 0, weight: 0 }),
      })),
      samples: samples.map((sample) => ({
        ...sample,
        outputText: textById.get(sample.id) ?? null,
      })),
      agreement: {
        kappa: kappa.kappa,
        labels: kappa.n,
        trusted: trust.trusted,
        enoughLabels: trust.enoughLabels,
        summary: trust.summary,
      },
      computedAt: review.computedAt.toISOString(),
    };
  }, readOnly);
}

/* ---- Ops review and override ----------------------------------------- */

async function lockAssignment(tx: Tx, actorId: string, assignmentId: string) {
  const [assignment] = await tx
    .select({ expertId: projectAssignments.expertId, projectId: projectAssignments.projectId })
    .from(projectAssignments)
    .where(eq(projectAssignments.id, assignmentId));
  if (assignment === undefined) throw notFound();
  // Users first, then the assignment, then its review.
  await lockExpertsForPersonalData(tx, [assignment.expertId], [], [actorId]);
  await tx
    .select({ id: projectAssignments.id })
    .from(projectAssignments)
    .where(eq(projectAssignments.id, assignmentId))
    .for('key share');
  return assignment;
}

/**
 * Ops scores pieces of work (1–5) and says whether there was a compliance
 * breach. The project's reviews are recomputed in the same transaction, so
 * the new tier shows at once.
 */
export function submitReview(
  { db }: Deps,
  actorId: string,
  input: {
    assignmentId: string;
    scores: { sampleId: string; score: number }[];
    complianceBreach: boolean;
  },
) {
  return retryableTransaction(db, async (tx) => {
    const { projectId } = await lockAssignment(tx, actorId, input.assignmentId);
    const now = new Date();
    for (const { sampleId, score } of input.scores) {
      const updated = await tx
        .update(assignmentWorkSamples)
        .set({ reviewerScore: score, reviewedAt: now, reviewedBy: actorId })
        .where(
          and(
            eq(assignmentWorkSamples.id, sampleId),
            eq(assignmentWorkSamples.assignmentId, input.assignmentId),
          ),
        )
        .returning({ id: assignmentWorkSamples.id });
      if (updated.length === 0) throw notFound();
    }
    const [existing] = await tx
      .select({ assignmentId: assignmentQualityReviews.assignmentId })
      .from(assignmentQualityReviews)
      .where(eq(assignmentQualityReviews.assignmentId, input.assignmentId))
      .for('update');
    if (existing !== undefined) {
      await tx
        .update(assignmentQualityReviews)
        .set(
          input.complianceBreach
            ? {
                complianceBreach: true,
                tier: 'do_not_restaff',
                humanOverrideTier: null,
                overrideReason: null,
                overrideBy: null,
                overrideAt: null,
              }
            : { complianceBreach: false },
        )
        .where(eq(assignmentQualityReviews.assignmentId, input.assignmentId));
    }
    const results = await recomputeReviews(tx, projectId, 'all', now);
    if (input.complianceBreach && existing === undefined) {
      await tx
        .update(assignmentQualityReviews)
        .set({ complianceBreach: true, tier: 'do_not_restaff' })
        .where(eq(assignmentQualityReviews.assignmentId, input.assignmentId));
      await recomputeReviews(tx, projectId, [input.assignmentId], now);
    }
    const tier = input.complianceBreach
      ? 'do_not_restaff'
      : (results.get(input.assignmentId)?.tier ?? 'provisional');
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'quality_review.submitted',
      subjectType: 'project_assignment',
      subjectId: input.assignmentId,
      payload: {
        reviewedCount: input.scores.length,
        complianceBreach: input.complianceBreach,
        tier,
      },
    });
    return { tier: tierView(tier) };
  });
}

/** Sets or clears a person's tier. Logged. A compliance breach can't be lifted this way. */
export function overrideTier(
  { db }: Deps,
  actorId: string,
  input: { assignmentId: string; tier: QualityTier | null; reason: string | null },
) {
  return retryableTransaction(db, async (tx) => {
    await lockAssignment(tx, actorId, input.assignmentId);
    const [review] = await tx
      .select({
        tier: assignmentQualityReviews.tier,
        breach: assignmentQualityReviews.complianceBreach,
      })
      .from(assignmentQualityReviews)
      .where(eq(assignmentQualityReviews.assignmentId, input.assignmentId))
      .for('update');
    if (review === undefined) throw notFound();
    if (review.breach && input.tier !== null && input.tier !== 'do_not_restaff') {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'compliance_breach',
        message: 'This assignment has a compliance breach, so it can only be do not re-staff.',
      });
    }
    if (input.tier !== null && (input.reason === null || input.reason.trim().length < 10)) {
      throw new AppError({
        code: 'BAD_REQUEST',
        reason: 'invalid_input',
        message: 'Say why, in at least 10 characters.',
      });
    }
    await tx
      .update(assignmentQualityReviews)
      .set(
        input.tier === null
          ? { humanOverrideTier: null, overrideReason: null, overrideBy: null, overrideAt: null }
          : {
              humanOverrideTier: input.tier,
              overrideReason: input.reason?.trim() ?? null,
              overrideBy: actorId,
              overrideAt: new Date(),
            },
      )
      .where(eq(assignmentQualityReviews.assignmentId, input.assignmentId));
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'quality_review.overridden',
      subjectType: 'project_assignment',
      subjectId: input.assignmentId,
      payload: { tier: input.tier, computedTier: review.tier },
    });
    const tier = effectiveTier(review.tier, input.tier, review.breach);
    return { tier: tierView(tier) };
  });
}

/* ---- Re-staffing ------------------------------------------------------ */

/**
 * Who the list recommends, best first. Provisional and needs-review experts
 * wait for a person; do not re-staff never shows.
 */
const RESTAFF_ORDER: readonly QualityTier[] = ['restaff_priority', 'eligible'];

export async function listRestaff({ db }: Deps, projectId: string) {
  return db.transaction(async (tx) => {
    const [project] = await tx
      .select({ id: projects.id, name: projects.name, status: projects.status })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (project === undefined) throw notFound();
    const onProject = new Set(
      (
        await tx
          .select({ expertId: projectAssignments.expertId })
          .from(projectAssignments)
          .where(
            and(
              eq(projectAssignments.projectId, projectId),
              eq(projectAssignments.status, 'active'),
            ),
          )
      ).map(({ expertId }) => expertId),
    );
    const tiers = [...(await readExpertQualityTiers(tx, null)).values()].filter(
      (entry) => entry.projectId !== projectId && !onProject.has(entry.expertId),
    );
    const people =
      tiers.length === 0
        ? []
        : await tx
            .select({ id: users.id, name: users.fullName })
            .from(users)
            .where(
              and(
                inArray(
                  users.id,
                  tiers.map(({ expertId }) => expertId),
                ),
                eq(users.status, 'active'),
                isNull(users.anonymizedAt),
              ),
            );
    const names = new Map(people.map(({ id, name }) => [id, name]));
    const contacted = await readProjectOutreach(
      tx,
      projectId,
      tiers.map(({ expertId }) => expertId),
    );
    const rows = [];
    for (const entry of tiers) {
      const name = names.get(entry.expertId);
      if (name === undefined || !RESTAFF_ORDER.includes(entry.tier)) continue;
      rows.push({
        expertId: entry.expertId,
        expertName: name,
        fromAssignmentId: entry.assignmentId,
        fromProjectName: entry.projectName,
        tier: tierView(entry.tier),
        composite: entry.composite,
        reason: pastPerformanceReason({
          tier: entry.tier,
          projectName: entry.projectName,
          score: entry.composite,
          tasks: entry.tasks,
        }),
        invited: await alreadySent(tx, entry.expertId, restaffKey(projectId, entry.expertId)),
        /** Either page emailed them about this project in the last 7 days. */
        contactedAt: contacted.get(entry.expertId) ?? null,
      });
    }
    rows.sort(
      (a, b) =>
        RESTAFF_ORDER.indexOf(a.tier.tier) - RESTAFF_ORDER.indexOf(b.tier.tier) ||
        b.composite - a.composite ||
        a.expertId.localeCompare(b.expertId),
    );
    const excluded = tiers.filter((entry) => entry.tier === 'do_not_restaff').length;
    const waiting = tiers.filter(
      (entry) => entry.tier === 'provisional' || entry.tier === 'needs_review',
    ).length;
    return { project: { id: project.id, name: project.name }, rows, excluded, waiting };
  }, readOnly);
}

export const restaffKey = (projectId: string, expertId: string) =>
  `restaff:${projectId.toLowerCase()}:${expertId.toLowerCase()}`;

/** Projects ops can re-staff for: not archived or completed. */
export async function listTargetProjects({ db }: Deps) {
  const rows = await db
    .select({ id: projects.id, name: projects.name, status: projects.status })
    .from(projects)
    .where(and(ne(projects.status, 'archived'), ne(projects.status, 'completed')))
    .orderBy(desc(projects.createdAt), desc(projects.id))
    .limit(50);
  return { projects: rows };
}

/**
 * Invites one expert to a project through the shared email layer
 * (`expert.reactivation`, sent by the worker's `email.send`). One email per expert
 * and project, however often it's clicked. W5 owns the full invite with pay and acceptance.
 */
export function inviteToProject(
  { db, env }: Pick<Context, 'db' | 'env'>,
  actorId: string,
  input: { projectId: string; expertId: string },
) {
  const projectId = input.projectId.toLowerCase();
  const expertId = input.expertId.toLowerCase();
  return retryableTransaction(db, async (tx) => {
    await lockExpertsForPersonalData(tx, [expertId], [], [actorId]);
    const [project] = await tx
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(and(eq(projects.id, projectId), ne(projects.status, 'archived')))
      .for('key share');
    if (project === undefined) throw notFound();
    const entry = (await readExpertQualityTiers(tx, [expertId])).get(expertId);
    if (entry === undefined || !RESTAFF_ORDER.includes(entry.tier)) {
      throw new AppError({
        code: 'PRECONDITION_FAILED',
        reason: 'not_restaffable',
        message: 'This expert isn’t on the re-staff list.',
      });
    }
    const dedupeKey = restaffKey(projectId, expertId);
    if (await alreadySent(tx, expertId, dedupeKey)) {
      return { invited: true, alreadyInvited: true, alreadyContactedAt: null };
    }
    const [who] = await tx
      .select({ fullName: users.fullName })
      .from(users)
      .where(eq(users.id, expertId));
    const role = await readRoleDetails(tx, projectId);
    const shared = (await readReturningExperts(tx, projectId, [expertId])).get(expertId)?.shared;
    // Experts never see a tier name; say what it means instead.
    const praise =
      entry.tier === 'restaff_priority'
        ? `reviewers rated your work on ${entry.projectName} among the strongest`
        : `your work on ${entry.projectName} met our quality bar`;
    const { queued, alreadyContactedAt } = await sendTemplatedEmail(tx, {
      to: { userId: expertId },
      template: 'expert.reactivation',
      vars: {
        firstName: who?.fullName.split(/\s+/)[0] || 'there',
        projectName: project.name,
        pastProjectName: entry.projectName,
        inviteUrl: new URL('/projects', env.EXPERT_APP_URL).href,
        fitReasons: fitReasons(shared ?? [], [praise]),
        ...role,
      },
      dedupeKey,
      // Bring back may have emailed them about this project in the last 7 days.
      outreach: { projectId },
    });
    if (alreadyContactedAt !== undefined) {
      return { invited: false, alreadyInvited: false, alreadyContactedAt };
    }
    if (queued) {
      await recordModuleEvent(tx, events, {
        actor: { id: actorId, role: 'ops' },
        type: 'expert.restaff_invited',
        subjectType: 'project',
        subjectId: projectId,
        payload: { expertId, fromAssignmentId: entry.assignmentId, tier: entry.tier },
      });
    }
    return { invited: true, alreadyInvited: !queued, alreadyContactedAt: null };
  });
}

/* ---- Expert record slot ----------------------------------------------- */

/** Every reviewed assignment for one expert, newest first. Ops only. */
export async function readExpertQuality({ db }: Deps, expertId: string) {
  const rows = await db
    .select({
      assignmentId: assignmentQualityReviews.assignmentId,
      projectName: projects.name,
      tier: assignmentQualityReviews.tier,
      override: assignmentQualityReviews.humanOverrideTier,
      breach: assignmentQualityReviews.complianceBreach,
      composite: assignmentQualityReviews.composite,
      bandLow: assignmentQualityReviews.bandLow,
      bandHigh: assignmentQualityReviews.bandHigh,
      reasonCodes: assignmentQualityReviews.reasonCodes,
      tasks: sql<number>`coalesce((${assignmentQualityReviews.metrics}->>'submitted')::int, 0)`,
    })
    .from(assignmentQualityReviews)
    .innerJoin(projectAssignments, eq(projectAssignments.id, assignmentQualityReviews.assignmentId))
    .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
    .where(eq(projectAssignments.expertId, expertId))
    .orderBy(desc(projectAssignments.assignedAt))
    .limit(20);
  return {
    reviews: rows.map((row) => {
      const tier = effectiveTier(row.tier, row.override, row.breach);
      return {
        assignmentId: row.assignmentId,
        projectName: row.projectName,
        tier: tierView(tier),
        composite: row.composite,
        bandLow: row.bandLow,
        bandHigh: row.bandHigh,
        reasons: reasonsView(row.reasonCodes),
        summary: pastPerformanceReason({
          tier,
          projectName: row.projectName,
          score: row.composite,
          tasks: row.tasks,
        }),
      };
    }),
  };
}
