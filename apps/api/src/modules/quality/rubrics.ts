import {
  lockExpertsForPersonalData,
  projects,
  qualityRubrics,
  qualityRubricScores,
  qualityRubricVersions,
  type Tx,
} from '@aptura/db';
import {
  calibrationReport,
  JUDGE_TRUST_KAPPA,
  MIN_GOLD_ITEMS,
  MIN_REVIEWED_TASKS,
  RUBRIC_LIMITS,
  SHRINKAGE_K,
  validateRubric,
  type RubricContent,
} from '@aptura/domain';
import { and, asc, count, desc, eq, max, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { retryableTransaction } from '../../core/transaction.js';
import { claudeAssessorStatus, claudeGraderFor } from './assessor.js';
import { events } from './events.js';
import { LATE_JOIN_DAYS } from './review.js';
import { CLAUDE_ASSESSOR_MODEL, estimateClaudeRun, gradeWithRubric } from './rubric-assessor.js';

/*
 * The rubric editor's server side. Ops creates a rubric for a project or a
 * task type and edits its newest version while it's a draft. The first score
 * locks a version (a database trigger does it, in the same statement), and a
 * locked version never changes: "New version" copies it into the next
 * number. Scoring and calibrating need a rubric with no errors.
 */

type Deps = Pick<Context, 'db'>;
type Env = Context['env'];

const text = (limit: number) => z.string().max(limit);
const key = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);

/** The shape of a rubric. `validateRubric` then checks it makes sense. */
export const rubricContentSchema = z.strictObject({
  task: text(RUBRIC_LIMITS.task),
  passMark: z.int().min(0).max(100),
  criteria: z
    .array(
      z.strictObject({
        key: z.string().max(40),
        name: text(RUBRIC_LIMITS.name),
        description: text(RUBRIC_LIMITS.description),
        weight: z.int().min(0).max(100),
        scaleMin: z.int().min(0).max(10),
        scaleMax: z.int().min(0).max(10),
        levels: z
          .array(
            z.strictObject({
              score: z.int().min(0).max(10),
              descriptor: text(RUBRIC_LIMITS.descriptor),
            }),
          )
          .max(11),
      }),
    )
    .max(RUBRIC_LIMITS.criteria),
  anchors: z
    .array(
      z.strictObject({
        key: z.string().max(40),
        title: text(RUBRIC_LIMITS.name),
        text: text(RUBRIC_LIMITS.anchorText),
        levels: z.record(key, z.int().min(0).max(10)),
        note: text(RUBRIC_LIMITS.note),
      }),
    )
    .max(RUBRIC_LIMITS.anchors),
  gates: z
    .array(
      z.strictObject({
        key: z.string().max(40),
        label: text(RUBRIC_LIMITS.name),
        description: text(RUBRIC_LIMITS.description),
        signals: z.array(text(RUBRIC_LIMITS.signal)).max(RUBRIC_LIMITS.signals),
      }),
    )
    .max(RUBRIC_LIMITS.gates),
});

/** A new rubric starts with one criterion on a 1–4 scale, ready to fill in. */
export function blankRubric(task: string): RubricContent {
  return {
    task,
    passMark: 60,
    criteria: [
      {
        key: 'criterion_1',
        name: '',
        description: '',
        weight: 100,
        scaleMin: 1,
        scaleMax: 4,
        levels: [1, 2, 3, 4].map((score) => ({ score, descriptor: '' })),
      },
    ],
    anchors: [],
    gates: [],
  };
}

const notFound = () =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'We couldn’t find that rubric.',
  });

const lockedError = () =>
  new AppError({
    code: 'CONFLICT',
    reason: 'rubric_locked',
    message: 'This version has scored work, so it can’t change. Make a new version instead.',
  });

const hasErrors = () =>
  new AppError({
    code: 'PRECONDITION_FAILED',
    reason: 'rubric_invalid',
    message: 'Fix the rubric’s errors before using it to score.',
  });

const readOnly = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

/** The late-joiner and small-sample rules from the re-staff tiers, shown read-only. */
export function fairnessNotes(): string[] {
  return [
    `Small samples: every dimension is pulled toward the project mean as if the project had ${SHRINKAGE_K} extra observations, so 2 tasks can't look extreme either way.`,
    `Under ${MIN_GOLD_ITEMS} gold items or ${MIN_REVIEWED_TASKS} reviewed tasks the tier is Provisional, never Do not re-staff, unless there is a compliance breach.`,
    `Late joiners (more than ${LATE_JOIN_DAYS} days after the first person on the project) are judged per active day since they joined, against peers over the same days.`,
    'Uncertainty helps the expert: promotions use the low end of the 80% band, and Do not re-staff on score needs the high end under 55.',
    `The AI judge is trusted for a project only at Cohen's κ ≥ ${JUDGE_TRUST_KAPPA} against human scores. Humans decide when the two disagree.`,
  ];
}

/* ---- Reads -------------------------------------------------------------- */

export async function listRubrics({ db }: Deps) {
  const rows = await db
    .select({
      id: qualityRubrics.id,
      name: qualityRubrics.name,
      taskType: qualityRubrics.taskType,
      projectName: projects.name,
      versions: count(qualityRubricVersions.id),
      latest: max(qualityRubricVersions.version),
    })
    .from(qualityRubrics)
    .leftJoin(projects, eq(projects.id, qualityRubrics.projectId))
    .leftJoin(qualityRubricVersions, eq(qualityRubricVersions.rubricId, qualityRubrics.id))
    .groupBy(qualityRubrics.id, projects.name)
    .orderBy(asc(qualityRubrics.name))
    .limit(200);
  const newest = await db
    .selectDistinctOn([qualityRubricVersions.rubricId], {
      rubricId: qualityRubricVersions.rubricId,
      id: qualityRubricVersions.id,
    })
    .from(qualityRubricVersions)
    .orderBy(qualityRubricVersions.rubricId, desc(qualityRubricVersions.version));
  const newestId = new Map(newest.map(({ rubricId, id }) => [rubricId, id]));
  return {
    rubrics: rows.map((row) => ({
      latestVersionId: newestId.get(row.id) ?? null,
      id: row.id,
      name: row.name,
      scope:
        row.projectName === null
          ? `Task type: ${row.taskType ?? ''}`
          : `Project: ${row.projectName}`,
      versions: row.versions,
      latest: row.latest ?? 0,
    })),
  };
}

export async function readRubric({ db, env }: Pick<Context, 'db' | 'env'>, rubricId: string) {
  return db.transaction(async (tx) => {
    const [rubric] = await tx
      .select({
        id: qualityRubrics.id,
        name: qualityRubrics.name,
        taskType: qualityRubrics.taskType,
        projectId: qualityRubrics.projectId,
        projectName: projects.name,
      })
      .from(qualityRubrics)
      .leftJoin(projects, eq(projects.id, qualityRubrics.projectId))
      .where(eq(qualityRubrics.id, rubricId));
    if (rubric === undefined) throw notFound();
    const versions = await tx
      .select({
        id: qualityRubricVersions.id,
        version: qualityRubricVersions.version,
        content: qualityRubricVersions.content,
        lockedAt: qualityRubricVersions.lockedAt,
        updatedAt: qualityRubricVersions.updatedAt,
      })
      .from(qualityRubricVersions)
      .where(eq(qualityRubricVersions.rubricId, rubricId))
      .orderBy(desc(qualityRubricVersions.version));
    const scores = await tx
      .select({
        id: qualityRubricScores.id,
        versionId: qualityRubricScores.rubricVersionId,
        label: qualityRubricScores.label,
        assessor: qualityRubricScores.assessor,
        overall: qualityRubricScores.overall,
        gatesTripped: qualityRubricScores.gatesTripped,
        fallback: qualityRubricScores.fallback,
        createdAt: qualityRubricScores.createdAt,
      })
      .from(qualityRubricScores)
      .innerJoin(
        qualityRubricVersions,
        eq(qualityRubricVersions.id, qualityRubricScores.rubricVersionId),
      )
      .where(eq(qualityRubricVersions.rubricId, rubricId))
      .orderBy(desc(qualityRubricScores.createdAt), desc(qualityRubricScores.id))
      .limit(50);
    const status = claudeAssessorStatus(env);
    return {
      rubric: {
        id: rubric.id,
        name: rubric.name,
        scope:
          rubric.projectName === null
            ? `Task type: ${rubric.taskType ?? ''}`
            : `Project: ${rubric.projectName}`,
      },
      versions: versions.map((version) => {
        const content = version.content as RubricContent;
        return {
          id: version.id,
          version: version.version,
          content,
          check: validateRubric(content),
          locked: version.lockedAt !== null,
          lockedAt: version.lockedAt?.toISOString() ?? null,
          updatedAt: version.updatedAt.toISOString(),
          scoreCount: scores.filter(({ versionId }) => versionId === version.id).length,
          estimate: estimateClaudeRun(
            content,
            content.anchors.map(({ text }) => ({ text, reference: null })),
          ),
        };
      }),
      scores: scores.map((score) => ({ ...score, createdAt: score.createdAt.toISOString() })),
      fairnessNotes: fairnessNotes(),
      claude: { ...status, model: CLAUDE_ASSESSOR_MODEL },
    };
  }, readOnly);
}

/* ---- Writes ------------------------------------------------------------- */

/** Users first: the ops actor, shared, before any rubric row. */
async function lockActor(tx: Tx, actorId: string) {
  await lockExpertsForPersonalData(tx, [], [], [actorId]);
}

export function createRubric(
  { db }: Deps,
  actorId: string,
  input: {
    name: string;
    projectId?: string | undefined;
    taskType?: string | undefined;
    /** Start from a copy of this version instead of a blank rubric. */
    fromVersionId?: string | undefined;
  },
) {
  const name = input.name.trim();
  return retryableTransaction(db, async (tx) => {
    await lockActor(tx, actorId);
    if (input.projectId !== undefined) {
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .for('key share');
      if (project === undefined) throw notFound();
    }
    const [taken] = await tx
      .select({ id: qualityRubrics.id })
      .from(qualityRubrics)
      .where(eq(qualityRubrics.name, name));
    if (taken !== undefined) {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'rubric_name_taken',
        message: 'A rubric already has that name.',
      });
    }
    let start = blankRubric(`What the expert is asked to do for ${name}.`);
    if (input.fromVersionId !== undefined) {
      const [from] = await tx
        .select({ content: qualityRubricVersions.content })
        .from(qualityRubricVersions)
        .where(eq(qualityRubricVersions.id, input.fromVersionId));
      if (from === undefined) throw notFound();
      start = from.content as RubricContent;
    }
    const [rubric] = await tx
      .insert(qualityRubrics)
      .values({
        name,
        projectId: input.projectId ?? null,
        taskType: input.projectId === undefined ? (input.taskType ?? null) : null,
        createdBy: actorId,
      })
      .returning({ id: qualityRubrics.id });
    if (rubric === undefined) throw new Error('quality: rubric not inserted');
    const [version] = await tx
      .insert(qualityRubricVersions)
      .values({
        rubricId: rubric.id,
        version: 1,
        content: start,
        updatedBy: actorId,
      })
      .returning({ id: qualityRubricVersions.id });
    if (version === undefined) throw new Error('quality: rubric version not inserted');
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'quality_rubric.created',
      subjectType: 'quality_rubric',
      subjectId: rubric.id,
      payload: { versionId: version.id },
    });
    return { rubricId: rubric.id, versionId: version.id };
  });
}

async function lockVersion(tx: Tx, versionId: string) {
  const [version] = await tx
    .select({
      id: qualityRubricVersions.id,
      rubricId: qualityRubricVersions.rubricId,
      version: qualityRubricVersions.version,
      content: qualityRubricVersions.content,
      lockedAt: qualityRubricVersions.lockedAt,
    })
    .from(qualityRubricVersions)
    .where(eq(qualityRubricVersions.id, versionId))
    .for('update');
  if (version === undefined) throw notFound();
  return { ...version, content: version.content as RubricContent };
}

/** Saves a draft. Drafts may have errors; the editor shows them. */
export function saveRubricVersion(
  { db }: Deps,
  actorId: string,
  input: { versionId: string; content: RubricContent },
) {
  return retryableTransaction(db, async (tx) => {
    await lockActor(tx, actorId);
    const version = await lockVersion(tx, input.versionId);
    if (version.lockedAt !== null) throw lockedError();
    await tx
      .update(qualityRubricVersions)
      .set({ content: input.content, updatedBy: actorId })
      .where(eq(qualityRubricVersions.id, version.id));
    const check = validateRubric(input.content);
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'quality_rubric_version.saved',
      subjectType: 'quality_rubric_version',
      subjectId: version.id,
      payload: { errors: check.errors.length, warnings: check.warnings.length },
    });
    return { check };
  });
}

/** Copies a version into the next number, as a draft. */
export function newRubricVersion({ db }: Deps, actorId: string, input: { fromVersionId: string }) {
  return retryableTransaction(db, async (tx) => {
    await lockActor(tx, actorId);
    const from = await lockVersion(tx, input.fromVersionId);
    // Lock the parent, so two copies can't race for one number.
    await tx
      .select({ id: qualityRubrics.id })
      .from(qualityRubrics)
      .where(eq(qualityRubrics.id, from.rubricId))
      .for('update');
    const [{ latest } = { latest: 0 }] = await tx
      .select({ latest: sql<number>`coalesce(max(${qualityRubricVersions.version}), 0)::int` })
      .from(qualityRubricVersions)
      .where(eq(qualityRubricVersions.rubricId, from.rubricId));
    const [created] = await tx
      .insert(qualityRubricVersions)
      .values({
        rubricId: from.rubricId,
        version: latest + 1,
        content: from.content,
        updatedBy: actorId,
      })
      .returning({ id: qualityRubricVersions.id, version: qualityRubricVersions.version });
    if (created === undefined) throw new Error('quality: rubric version not inserted');
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'quality_rubric_version.created',
      subjectType: 'quality_rubric_version',
      subjectId: created.id,
      payload: { fromVersionId: from.id, version: created.version },
    });
    return { versionId: created.id, version: created.version };
  });
}

async function readUsableVersion({ db }: Deps, versionId: string) {
  const [version] = await db
    .select({ content: qualityRubricVersions.content })
    .from(qualityRubricVersions)
    .where(eq(qualityRubricVersions.id, versionId));
  if (version === undefined) throw notFound();
  const content = version.content as RubricContent;
  if (validateRubric(content).errors.length > 0) throw hasErrors();
  return content;
}

export type AssessorChoice = 'fake' | 'claude';

function graderFor(env: Env, assessor: AssessorChoice) {
  if (assessor === 'fake') return null;
  const grader = claudeGraderFor(env);
  if (grader === null) {
    throw new AppError({
      code: 'PRECONDITION_FAILED',
      reason: 'claude_off',
      message: 'Claude isn’t turned on here. Set QUALITY_ASSESSOR=claude and ANTHROPIC_API_KEY.',
    });
  }
  return grader;
}

/**
 * Grades one anchor without showing it to the assessor as an example, and
 * returns where it disagrees with the anchor's levels. Calibration never
 * locks the version: it's how ops improves the rubric before using it.
 */
export async function calibrateAnchor(
  { db, env }: Pick<Context, 'db' | 'env'>,
  input: { versionId: string; anchorKey: string; assessor: AssessorChoice },
) {
  const content = await readUsableVersion({ db }, input.versionId);
  const anchor = content.anchors.find(({ key }) => key === input.anchorKey);
  if (anchor === undefined) throw notFound();
  const grade = await gradeWithRubric(
    graderFor(env, input.assessor),
    content,
    { text: anchor.text, reference: null },
    { excludeAnchorKey: anchor.key },
  );
  const report = calibrationReport(content, [
    { anchorKey: anchor.key, levels: grade.levels, gatesTripped: grade.gatesTripped },
  ]);
  return {
    anchorKey: anchor.key,
    assessor: grade.assessor,
    fallback: grade.fallback,
    levels: grade.levels,
    gatesTripped: grade.gatesTripped,
    reasoning: grade.reasoning,
    evidence: grade.evidence,
    cells: report.anchors[0]?.cells ?? [],
    usage: grade.usage,
  };
}

/** Scores a piece of work and saves the score, which locks the version. */
export async function scoreRubricSample(
  { db, env }: Pick<Context, 'db' | 'env'>,
  actorId: string,
  input: { versionId: string; label: string; text: string; assessor: AssessorChoice },
) {
  const content = await readUsableVersion({ db }, input.versionId);
  // Grade outside the transaction: never hold locks across a network call.
  const grade = await gradeWithRubric(graderFor(env, input.assessor), content, {
    text: input.text,
    reference: null,
  });
  const saved = await retryableTransaction(db, async (tx) => {
    await lockActor(tx, actorId);
    const version = await lockVersion(tx, input.versionId);
    // The content may have changed while Claude was grading.
    if (JSON.stringify(version.content) !== JSON.stringify(content)) {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'rubric_changed',
        message: 'The rubric changed while this was being scored. Score it again.',
      });
    }
    const [score] = await tx
      .insert(qualityRubricScores)
      .values({
        rubricVersionId: version.id,
        assessor: grade.assessor,
        label: input.label.trim(),
        levels: grade.levels,
        overall: grade.score.overall,
        gatesTripped: grade.gatesTripped,
        fallback: grade.fallback,
        scoredBy: actorId,
      })
      .returning({ id: qualityRubricScores.id });
    if (score === undefined) throw new Error('quality: rubric score not inserted');
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'quality_rubric_version.scored',
      subjectType: 'quality_rubric_version',
      subjectId: version.id,
      payload: {
        scoreId: score.id,
        byClaude: grade.assessor === 'claude',
        gated: grade.gatesTripped.length > 0,
      },
    });
    return { scoreId: score.id, firstScore: version.lockedAt === null };
  });
  return {
    ...saved,
    assessor: grade.assessor,
    fallback: grade.fallback,
    levels: grade.levels,
    reasoning: grade.reasoning,
    evidence: grade.evidence,
    gatesTripped: grade.gatesTripped,
    flags: grade.flags,
    injectionSuspected: grade.injectionSuspected,
    overall: grade.score.overall,
    pass: grade.score.pass,
    modelOverall: grade.modelOverall,
    usage: grade.usage,
  };
}

/** For the demo hook and tests: inserts a seeded rubric once, by name. */
export async function insertSeedRubric(
  tx: Tx,
  seed: { name: string; taskType: string; content: RubricContent },
): Promise<boolean> {
  const [existing] = await tx
    .select({ id: qualityRubrics.id })
    .from(qualityRubrics)
    .where(and(eq(qualityRubrics.name, seed.name)));
  if (existing !== undefined) return false;
  const [rubric] = await tx
    .insert(qualityRubrics)
    .values({ name: seed.name, taskType: seed.taskType })
    .returning({ id: qualityRubrics.id });
  if (rubric === undefined) throw new Error('quality: seed rubric not inserted');
  await tx
    .insert(qualityRubricVersions)
    .values({ rubricId: rubric.id, version: 1, content: seed.content });
  return true;
}
