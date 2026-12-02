import { cohensKappa, judgeTrust } from '@aptura/domain';
import { BUILT_IN_RUBRIC } from '@aptura/domain';
import {
  assessWithFallback,
  ClaudeAssessor,
  overallScore,
  type AiAssessorPort,
  type AssessorGrade,
  type GradeExtras,
} from './assessor.js';
import {
  EVAL_CATEGORIES,
  EVAL_SAMPLES,
  type EvalCategory,
  type EvalSample,
} from './eval-fixtures.js';
import {
  claudeCost,
  estimateClaudeRun,
  type ClaudeRubricGrader,
  type FallbackReason,
} from './rubric-assessor.js';

export interface EvalRow {
  id: string;
  category: EvalCategory;
  task: string;
  output: string;
  humanScore: number;
  humanPass: boolean;
  aiScore: number;
  aiPass: boolean;
  aiFlags: string[];
  rationale: string;
  agree: boolean;
  /** |AI − human| on 1–5. */
  gap: number;
}

/** A row graded by Claude, with what it cost. */
export interface ClaudeEvalRow extends EvalRow {
  assessor: string;
  /** Set when the fake graded because Claude couldn't. */
  fallback: FallbackReason | null;
  injectionSuspected: boolean;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

/** Samples one "Run with Claude" grades at most. */
export const CLAUDE_EVAL_MAX_SAMPLES = 20;

export interface EvalSuiteResult {
  assessor: string;
  rows: EvalRow[];
  kappa: number;
  observedAgreement: number;
  labels: number;
  trusted: boolean;
  enoughLabels: boolean;
  provisional: boolean;
  badge: string;
  summary: string;
  byCategory: { category: EvalCategory; humanMean: number; aiMean: number; agreement: number }[];
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const mean = (values: number[]) =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

function evalRow(sample: EvalSample, grade: AssessorGrade): EvalRow {
  const aiScore = round1(overallScore(grade.criterionScores));
  const humanPass = sample.humanScore >= 3;
  return {
    id: sample.id,
    category: sample.category,
    task: sample.task,
    output: sample.output,
    humanScore: sample.humanScore,
    humanPass,
    aiScore,
    aiPass: grade.pass,
    aiFlags: grade.flags,
    rationale: grade.rationale,
    agree: grade.pass === humanPass,
    gap: round1(Math.abs(aiScore - sample.humanScore)),
  };
}

/** Grades every made-up sample and compares the AI judge with the human scores. */
export async function runEvalSuite(assessor: AiAssessorPort): Promise<EvalSuiteResult> {
  const grades = await Promise.all(
    EVAL_SAMPLES.map((sample) =>
      assessWithFallback(assessor, {
        taskRef: sample.id,
        outputText: sample.output,
        reference: sample.reference,
      }),
    ),
  );
  const rows = EVAL_SAMPLES.map((sample, index): EvalRow => {
    const grade = grades[index];
    if (grade === undefined) throw new Error('quality: missing eval grade');
    return evalRow(sample, grade);
  });
  const agreement = cohensKappa(rows.map(({ aiPass, humanPass }) => ({ a: aiPass, b: humanPass })));
  const trust = judgeTrust(agreement.kappa, agreement.n);
  return {
    assessor: grades[0]?.assessor ?? assessor.name,
    rows,
    kappa: agreement.kappa,
    observedAgreement: round1(agreement.observed * 100),
    labels: agreement.n,
    trusted: trust.trusted,
    enoughLabels: trust.enoughLabels,
    provisional: trust.provisional,
    badge: trust.badge,
    summary: trust.summary,
    byCategory: EVAL_CATEGORIES.map((category) => {
      const mine = rows.filter((row) => row.category === category);
      return {
        category,
        humanMean: round1(mean(mine.map(({ humanScore }) => humanScore))),
        aiMean: round1(mean(mine.map(({ aiScore }) => aiScore))),
        agreement: round1(
          (100 * mine.filter(({ agree }) => agree).length) / Math.max(1, mine.length),
        ),
      };
    }),
  };
}

/** The samples a Claude run grades, in order, and what it would cost before anything is sent. */
export function claudeEvalPlan() {
  const samples = EVAL_SAMPLES.slice(0, CLAUDE_EVAL_MAX_SAMPLES);
  return {
    sampleIds: samples.map(({ id }) => id),
    estimate: estimateClaudeRun(
      BUILT_IN_RUBRIC,
      samples.map(({ output, reference }) => ({ text: output, reference })),
    ),
  };
}

/**
 * Grades one made-up sample with Claude. The page calls this once per
 * sample, so each request stays inside the API's request deadline, and works
 * out κ from the rows itself. Falls back to the fake, and says so.
 */
export async function gradeEvalSampleWithClaude(
  grader: ClaudeRubricGrader,
  sampleId: string,
): Promise<ClaudeEvalRow | null> {
  const sample = EVAL_SAMPLES.slice(0, CLAUDE_EVAL_MAX_SAMPLES).find(({ id }) => id === sampleId);
  if (sample === undefined) return null;
  const grade: AssessorGrade & GradeExtras = await new ClaudeAssessor(grader).assess({
    taskRef: sample.id,
    outputText: sample.output,
    reference: sample.reference,
  });
  const inputTokens = grade.usage?.inputTokens ?? 0;
  const outputTokens = grade.usage?.outputTokens ?? 0;
  return {
    ...evalRow(sample, grade),
    assessor: grade.assessor,
    fallback: grade.fallback ?? null,
    injectionSuspected: grade.injectionSuspected ?? grade.flags.includes('off_task'),
    inputTokens,
    outputTokens,
    usd: Math.round(claudeCost(inputTokens, outputTokens) * 1_000_000) / 1_000_000,
  };
}
