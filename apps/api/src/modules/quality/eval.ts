import { cohensKappa, judgeTrust } from '@aptura/domain';
import { assessWithFallback, overallScore, type AiAssessorPort } from './assessor.js';
import { EVAL_CATEGORIES, EVAL_SAMPLES, type EvalCategory } from './eval-fixtures.js';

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

export interface EvalSuiteResult {
  assessor: string;
  rows: EvalRow[];
  kappa: number;
  observedAgreement: number;
  labels: number;
  trusted: boolean;
  enoughLabels: boolean;
  summary: string;
  byCategory: { category: EvalCategory; humanMean: number; aiMean: number; agreement: number }[];
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const mean = (values: number[]) =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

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
