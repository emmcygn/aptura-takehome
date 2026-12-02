import {
  aiAssessments,
  assignmentQualityReviews,
  assignmentWorkSamples,
  projectAssignments,
  projects,
  type QualityReasonCode,
  type Tx,
} from '@aptura/db';
import {
  activeDaysBetween,
  QUALITY_DIMENSIONS,
  scoreAssignment,
  type AssignmentEvidence,
  type ProjectPrior,
  type QualityDimension,
  type QualityResult,
} from '@aptura/domain';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { overallScore, type Criterion } from './assessor.js';

/** Used for a dimension no one on the project has data for yet. */
export const DEFAULT_PRIOR: ProjectPrior = {
  means: {
    gold_accuracy: 80,
    reviewer_score: 60,
    ai_depth: 60,
    reliability: 85,
    responsiveness: 70,
    throughput: 80,
  },
  peerTasksPerActiveDay: 1,
};

/** Joining more than this long after the project's first person counts as joining late. */
export const LATE_JOIN_DAYS = 7;
const DAY_MS = 86_400_000;

export interface SampleRow {
  id: string;
  assignmentId: string;
  taskRef: string;
  assignedAt: Date;
  dueAt: Date | null;
  submittedAt: Date | null;
  abandoned: boolean;
  goldCorrect: boolean | null;
  reviewerScore: number | null;
  ai: {
    scores: Record<Criterion, number>;
    pass: boolean;
    flags: string[];
  } | null;
}

interface AssignmentRow {
  id: string;
  expertId: string;
  assignedAt: Date;
  endedAt: Date | null;
}

/** Each sample with its newest AI grade. */
export async function loadSamples(tx: Tx, assignmentIds: readonly string[]): Promise<SampleRow[]> {
  if (assignmentIds.length === 0) return [];
  const samples = await tx
    .select({
      id: assignmentWorkSamples.id,
      assignmentId: assignmentWorkSamples.assignmentId,
      taskRef: assignmentWorkSamples.taskRef,
      assignedAt: assignmentWorkSamples.assignedAt,
      dueAt: assignmentWorkSamples.dueAt,
      submittedAt: assignmentWorkSamples.submittedAt,
      abandoned: assignmentWorkSamples.abandoned,
      goldCorrect: assignmentWorkSamples.goldCorrect,
      reviewerScore: assignmentWorkSamples.reviewerScore,
    })
    .from(assignmentWorkSamples)
    .where(inArray(assignmentWorkSamples.assignmentId, [...assignmentIds]))
    .orderBy(asc(assignmentWorkSamples.assignedAt), asc(assignmentWorkSamples.taskRef));
  if (samples.length === 0) return [];
  const grades = await tx
    .selectDistinctOn([aiAssessments.workSampleId], {
      workSampleId: aiAssessments.workSampleId,
      scores: aiAssessments.criterionScores,
      pass: aiAssessments.pass,
      flags: aiAssessments.flags,
    })
    .from(aiAssessments)
    .where(
      inArray(
        aiAssessments.workSampleId,
        samples.map(({ id }) => id),
      ),
    )
    .orderBy(aiAssessments.workSampleId, desc(aiAssessments.createdAt), desc(aiAssessments.id));
  const byId = new Map(grades.map((grade) => [grade.workSampleId, grade]));
  return samples.map((sample) => {
    const grade = byId.get(sample.id);
    return {
      ...sample,
      ai:
        grade === undefined
          ? null
          : {
              scores: grade.scores as Record<Criterion, number>,
              pass: grade.pass,
              flags: grade.flags,
            },
    };
  });
}

/** The raw evidence for one assignment, from its samples. */
export function evidenceOf(
  samples: readonly SampleRow[],
  options: {
    activeDays: number;
    joinedLate: boolean;
    complianceBreach: boolean;
    reviewerAlpha: number | null;
  },
): AssignmentEvidence {
  const gold = samples.filter(({ goldCorrect }) => goldCorrect !== null);
  const closed = samples.filter(({ submittedAt, abandoned }) => submittedAt !== null || abandoned);
  const submitted = samples.filter(({ submittedAt }) => submittedAt !== null);
  const assessed = samples.filter(({ ai }) => ai !== null);
  return {
    gold: { items: gold.length, correct: gold.filter(({ goldCorrect }) => goldCorrect).length },
    reviewerScores: samples.flatMap(({ reviewerScore }) =>
      reviewerScore === null ? [] : [reviewerScore],
    ),
    aiDepthScores: assessed.flatMap(({ ai }) => (ai === null ? [] : [ai.scores.depth])),
    tasks: {
      closed: closed.length,
      onTime: submitted.filter(
        ({ submittedAt, dueAt }) =>
          dueAt === null || (submittedAt !== null && submittedAt <= dueAt),
      ).length,
      abandoned: samples.filter(({ abandoned }) => abandoned).length,
    },
    responseHours: submitted.map(
      ({ submittedAt, assignedAt }) =>
        ((submittedAt?.getTime() ?? assignedAt.getTime()) - assignedAt.getTime()) / 3_600_000,
    ),
    submitted: submitted.length,
    activeDays: options.activeDays,
    joinedLate: options.joinedLate,
    complianceBreach: options.complianceBreach,
    thinInput: {
      flagged: assessed.filter(({ ai }) => ai?.flags.includes('thin_input')).length,
      assessed: assessed.length,
    },
    aiHumanPairs: samples.flatMap(({ ai, reviewerScore }) =>
      ai === null || reviewerScore === null
        ? []
        : [{ ai: overallScore(ai.scores), human: reviewerScore }],
    ),
    reviewerAlpha: options.reviewerAlpha,
  };
}

/** Everything the project's reviews are computed from, read once. */
export interface ProjectQualityData {
  projectId: string;
  projectName: string;
  firstJoinedAt: Date;
  assignments: AssignmentRow[];
  samples: Map<string, SampleRow[]>;
  reviews: Map<string, { complianceBreach: boolean; reviewerAlpha: number | null }>;
}

export async function loadProjectQualityData(
  tx: Tx,
  projectId: string,
): Promise<ProjectQualityData | null> {
  const [project] = await tx
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (project === undefined) return null;
  const assignments = await tx
    .select({
      id: projectAssignments.id,
      expertId: projectAssignments.expertId,
      assignedAt: projectAssignments.assignedAt,
      endedAt: projectAssignments.endedAt,
    })
    .from(projectAssignments)
    .where(eq(projectAssignments.projectId, projectId))
    .orderBy(asc(projectAssignments.assignedAt), asc(projectAssignments.id));
  const ids = assignments.map(({ id }) => id);
  const samples = new Map<string, SampleRow[]>();
  for (const sample of await loadSamples(tx, ids)) {
    const list = samples.get(sample.assignmentId) ?? [];
    list.push(sample);
    samples.set(sample.assignmentId, list);
  }
  const reviews = new Map<string, { complianceBreach: boolean; reviewerAlpha: number | null }>();
  if (ids.length > 0) {
    const rows = await tx
      .select({
        assignmentId: assignmentQualityReviews.assignmentId,
        complianceBreach: assignmentQualityReviews.complianceBreach,
        metrics: assignmentQualityReviews.metrics,
      })
      .from(assignmentQualityReviews)
      .where(inArray(assignmentQualityReviews.assignmentId, ids));
    for (const row of rows) {
      const alpha = (row.metrics as { reviewerAlpha?: unknown }).reviewerAlpha;
      reviews.set(row.assignmentId, {
        complianceBreach: row.complianceBreach,
        reviewerAlpha: typeof alpha === 'number' ? alpha : null,
      });
    }
  }
  return {
    projectId: project.id,
    projectName: project.name,
    firstJoinedAt: assignments[0]?.assignedAt ?? new Date(0),
    assignments,
    samples,
    reviews,
  };
}

function windowOf(assignment: AssignmentRow, now: Date) {
  return { start: assignment.assignedAt, end: assignment.endedAt ?? now };
}

/**
 * The project's mean for each dimension, from everyone's observed values, and
 * peers' pace over this assignment's own window: tasks handed in by others
 * between this person joining and leaving, per day each of them was there.
 */
export function projectPrior(
  data: ProjectQualityData,
  forAssignmentId: string,
  now: Date,
): ProjectPrior {
  const target = data.assignments.find(({ id }) => id === forAssignmentId);
  const sums = Object.fromEntries(
    QUALITY_DIMENSIONS.map((d) => [d, { total: 0, count: 0 }]),
  ) as Record<QualityDimension, { total: number; count: number }>;
  for (const assignment of data.assignments) {
    const samples = data.samples.get(assignment.id) ?? [];
    if (samples.length === 0) continue;
    const { start, end } = windowOf(assignment, now);
    const observed = scoreAssignment(
      evidenceOf(samples, {
        activeDays: activeDaysBetween(start, end),
        joinedLate: false,
        complianceBreach: false,
        reviewerAlpha: null,
      }),
      DEFAULT_PRIOR,
    ).dimensions;
    for (const dimension of QUALITY_DIMENSIONS) {
      const value = observed[dimension].observed;
      if (value !== null) {
        sums[dimension].total += value;
        sums[dimension].count += 1;
      }
    }
  }
  const means = Object.fromEntries(
    QUALITY_DIMENSIONS.map((d) => [
      d,
      sums[d].count === 0 ? DEFAULT_PRIOR.means[d] : sums[d].total / sums[d].count,
    ]),
  ) as Record<QualityDimension, number>;

  let peerTasksPerActiveDay = DEFAULT_PRIOR.peerTasksPerActiveDay;
  if (target !== undefined) {
    const window = windowOf(target, now);
    let tasks = 0;
    let days = 0;
    for (const peer of data.assignments) {
      if (peer.id === target.id) continue;
      const own = windowOf(peer, now);
      const start = Math.max(own.start.getTime(), window.start.getTime());
      const end = Math.min(own.end.getTime(), window.end.getTime());
      if (end <= start) continue;
      days += Math.max(1, Math.ceil((end - start) / DAY_MS));
      tasks += (data.samples.get(peer.id) ?? []).filter(
        ({ submittedAt }) =>
          submittedAt !== null && submittedAt.getTime() >= start && submittedAt.getTime() <= end,
      ).length;
    }
    if (days > 0 && tasks > 0) peerTasksPerActiveDay = tasks / days;
  }
  return { means, peerTasksPerActiveDay };
}

export interface ReviewMetrics {
  n: number;
  goldItems: number;
  goldCorrect: number;
  reviewedTasks: number;
  submitted: number;
  closed: number;
  onTime: number;
  abandoned: number;
  activeDays: number;
  joinedLate: boolean;
  thinInputFlagged: number;
  aiAssessed: number;
  reviewerAlpha: number | null;
  peerTasksPerActiveDay: number;
  decidedBy: string;
}

/** Scores one assignment from the loaded project data. Pure apart from `now`. */
export function computeReview(
  data: ProjectQualityData,
  assignmentId: string,
  now: Date,
): { result: QualityResult; metrics: ReviewMetrics } {
  const assignment = data.assignments.find(({ id }) => id === assignmentId);
  if (assignment === undefined) throw new Error('quality: assignment is not on this project');
  const samples = data.samples.get(assignmentId) ?? [];
  const saved = data.reviews.get(assignmentId);
  const { start, end } = windowOf(assignment, now);
  const joinedLate =
    assignment.assignedAt.getTime() - data.firstJoinedAt.getTime() > LATE_JOIN_DAYS * DAY_MS;
  const evidence = evidenceOf(samples, {
    activeDays: activeDaysBetween(start, end),
    joinedLate,
    complianceBreach: saved?.complianceBreach ?? false,
    reviewerAlpha: saved?.reviewerAlpha ?? null,
  });
  const prior = projectPrior(data, assignmentId, now);
  const result = scoreAssignment(evidence, prior);
  return {
    result,
    metrics: {
      n: samples.length,
      goldItems: evidence.gold.items,
      goldCorrect: evidence.gold.correct,
      reviewedTasks: evidence.reviewerScores.length,
      submitted: evidence.submitted,
      closed: evidence.tasks.closed,
      onTime: evidence.tasks.onTime,
      abandoned: evidence.tasks.abandoned,
      activeDays: evidence.activeDays,
      joinedLate,
      thinInputFlagged: evidence.thinInput.flagged,
      aiAssessed: evidence.thinInput.assessed,
      reviewerAlpha: evidence.reviewerAlpha,
      peerTasksPerActiveDay: Math.round(prior.peerTasksPerActiveDay * 100) / 100,
      decidedBy: result.decidedBy,
    },
  };
}

/**
 * Recomputes and saves the reviews of these assignments (all on one project).
 * Keeps what a person decided: the compliance flag and any override. Safe to
 * repeat. Call inside the caller's transaction.
 */
export async function recomputeReviews(
  tx: Tx,
  projectId: string,
  assignmentIds: readonly string[] | 'all',
  now: Date,
): Promise<Map<string, QualityResult>> {
  const data = await loadProjectQualityData(tx, projectId);
  const out = new Map<string, QualityResult>();
  if (data === null) return out;
  const targets =
    assignmentIds === 'all'
      ? data.assignments
          .filter(({ id }) => (data.samples.get(id) ?? []).length > 0)
          .map(({ id }) => id)
      : assignmentIds;
  for (const assignmentId of targets) {
    const { result, metrics } = computeReview(data, assignmentId, now);
    const values = {
      metrics,
      dimensionScores: result.dimensions,
      composite: result.composite,
      bandLow: result.bandLow,
      bandHigh: result.bandHigh,
      tier: result.tier,
      reasonCodes: result.reasonCodes as QualityReasonCode[],
      rubricVersion: result.rubricVersion,
      computedAt: now,
    };
    await tx
      .insert(assignmentQualityReviews)
      .values({ assignmentId, ...values })
      .onConflictDoUpdate({ target: assignmentQualityReviews.assignmentId, set: values });
    out.set(assignmentId, result);
  }
  return out;
}

/** The project an assignment is on, or null. */
export async function projectOfAssignment(tx: Tx, assignmentId: string): Promise<string | null> {
  const [row] = await tx
    .select({ projectId: projectAssignments.projectId })
    .from(projectAssignments)
    .where(and(eq(projectAssignments.id, assignmentId)));
  return row?.projectId ?? null;
}
