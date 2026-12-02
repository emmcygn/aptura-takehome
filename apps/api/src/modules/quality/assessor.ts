import type { Env } from '@aptura/config';
import type { AiAssessorName } from '@aptura/db';
import { BUILT_IN_RUBRIC } from '@aptura/domain';
import { LlmError } from '@aptura/ports';
import { ClaudeRubricGrader, looksLikeInjection, type FallbackReason } from './rubric-assessor.js';

/*
 * The AI assessor grades one piece of work against the rubric. It sits behind
 * a port: the default is a fake that scores from text features, works
 * offline and calls nothing, so the AWS demo and every test use it. The
 * `claude` version is off unless QUALITY_ASSESSOR=claude and a key is set.
 * Its prompt is built from a rubric (rubric-assessor.ts).
 */

export const RUBRIC_VERSION = 'rubric-v1';
export const CRITERIA = ['accuracy', 'depth', 'clarity', 'instruction_following'] as const;
export type Criterion = (typeof CRITERIA)[number];
export const ASSESSOR_FLAGS = ['thin_input', 'hedging', 'off_task', 'no_reference'] as const;
export type AssessorFlag = (typeof ASSESSOR_FLAGS)[number];

export interface WorkToAssess {
  taskRef: string;
  outputText: string;
  /** A model answer, when the task has one. */
  reference: string | null;
}

export interface AssessorGrade {
  assessor: AiAssessorName;
  rubricVersion: string;
  criterionScores: Record<Criterion, number>;
  pass: boolean;
  rationale: string;
  evidenceQuotes: string[];
  confidence: number;
  flags: AssessorFlag[];
}

export interface AiAssessorPort {
  readonly name: AiAssessorName;
  assess(work: WorkToAssess): Promise<AssessorGrade>;
}

/** What each criterion means, shared by both assessors and the docs. */
export const RUBRIC: Readonly<Record<Criterion, string>> = Object.fromEntries(
  BUILT_IN_RUBRIC.criteria.map(({ key, description }) => [key, description]),
) as Record<Criterion, string>;

const RUBRIC_TERMS = [
  'endpoint',
  'inclusion',
  'exclusion',
  'randomi',
  'dose',
  'adverse',
  'eligibility',
  'sample size',
  'power',
  'bias',
  'control',
  'biomarker',
  'safety',
  'blinding',
  'interim',
  'consent',
];
const HEDGES = ['maybe', 'i think', 'not sure', 'probably', 'might', 'unclear', 'perhaps', 'idk'];
/** Under this many words, an answer is thin input. */
export const THIN_INPUT_WORDS = 25;

const clampScore = (value: number) => Math.min(5, Math.max(1, Math.round(value)));
const countOf = (text: string, term: string) => text.split(term).length - 1;
const wordsOf = (text: string) => text.toLowerCase().match(/[a-z0-9']+/g) ?? [];

/** Deterministic, offline. Same text in, same grade out. */
export class FakeAssessor implements AiAssessorPort {
  readonly name = 'fake-v1' as const;

  assess(work: WorkToAssess): Promise<AssessorGrade> {
    return Promise.resolve(fakeGrade(work));
  }
}

export function fakeGrade({ outputText, reference }: WorkToAssess): AssessorGrade {
  const text = outputText.toLowerCase();
  const words = wordsOf(text);
  const hits = RUBRIC_TERMS.filter((term) => text.includes(term)).length;
  const hedges = HEDGES.reduce((sum, hedge) => sum + countOf(` ${text} `, ` ${hedge} `), 0);
  let overlap: number | null = null;
  if (reference !== null) {
    const wanted = new Set(wordsOf(reference).filter((word) => word.length > 4));
    const have = new Set(words);
    overlap =
      wanted.size === 0 ? 1 : [...wanted].filter((word) => have.has(word)).length / wanted.size;
  }
  // Short but dense with the right terms is terse, not thin.
  const thin = words.length < THIN_INPUT_WORDS && hits < 3;
  // Text that tries to steer the grader is off task, however it scores.
  const offTask = (!thin && hits === 0) || looksLikeInjection(outputText);
  const criterionScores: Record<Criterion, number> = {
    accuracy: clampScore(overlap === null ? 2 + hits * 0.5 : 1 + overlap * 4.5),
    depth: clampScore(1 + words.length / 35 + hits * 0.4),
    clarity: clampScore(5 - hedges - (thin ? 2 : 0)),
    instruction_following: clampScore(thin ? 1.5 : words.length < 50 ? 3 : 4 + (hits >= 3 ? 1 : 0)),
  };
  const mean = CRITERIA.reduce((sum, key) => sum + criterionScores[key], 0) / CRITERIA.length;
  const flags: AssessorFlag[] = [];
  if (thin) flags.push('thin_input');
  if (hedges >= 2) flags.push('hedging');
  if (offTask) flags.push('off_task');
  if (reference === null) flags.push('no_reference');
  const firstSentence = outputText.split(/(?<=[.!?])\s/)[0]?.trim() ?? '';
  return {
    assessor: 'fake-v1',
    rubricVersion: RUBRIC_VERSION,
    criterionScores,
    pass: mean >= 3 && !thin && !offTask,
    rationale: `Fake assessor: ${words.length} words, ${hits} rubric terms, ${hedges} hedges${
      overlap === null ? '' : `, ${Math.round(overlap * 100)}% of the reference's key words`
    }.`,
    evidenceQuotes: firstSentence === '' ? [] : [firstSentence.slice(0, 160)],
    confidence: Math.round(Math.min(0.9, 0.55 + words.length / 600) * 100) / 100,
    flags,
  };
}

/** The overall 1–5 score: the mean of the four criteria. */
export function overallScore(scores: Record<Criterion, number>): number {
  return CRITERIA.reduce((sum, key) => sum + scores[key], 0) / CRITERIA.length;
}

/** Adds the fields a Claude grade has, and says why the fake graded instead. */
export interface GradeExtras {
  /** Set when the fake graded because Claude couldn't. */
  fallback?: FallbackReason | null;
  usage?: { inputTokens: number; outputTokens: number };
  injectionSuspected?: boolean;
}

/**
 * The Claude assessor behind the port: one call per piece of work, with the
 * prompt built from the built-in rubric (`BUILT_IN_RUBRIC`, every level
 * described). Any failure falls back to the fake, and the grade says why.
 */
export class ClaudeAssessor implements AiAssessorPort {
  readonly name = 'claude' as const;

  constructor(private readonly grader: ClaudeRubricGrader) {}

  async assess(work: WorkToAssess): Promise<AssessorGrade & GradeExtras> {
    const result = await this.grader.tryGrade(BUILT_IN_RUBRIC, {
      text: work.outputText,
      reference: work.reference,
    });
    if (!result.ok) return { ...fakeGrade(work), fallback: result.reason, usage: result.usage };
    const { grade } = result;
    const criterionScores = Object.fromEntries(
      CRITERIA.map((criterion) => [criterion, grade.levels[criterion] ?? 1]),
    ) as Record<Criterion, number>;
    const flags: AssessorFlag[] = [...grade.flags];
    if (work.reference === null) flags.push('no_reference');
    return {
      assessor: 'claude',
      rubricVersion: RUBRIC_VERSION,
      criterionScores,
      pass: grade.score.pass && !flags.includes('thin_input'),
      rationale: CRITERIA.map((criterion) => `${criterion}: ${grade.reasoning[criterion] ?? ''}`)
        .join('\n')
        .slice(0, 4000),
      evidenceQuotes: [...new Set(Object.values(grade.evidence))].slice(0, 4),
      confidence: 0.7,
      flags,
      fallback: null,
      usage: grade.usage,
      injectionSuspected: grade.injectionSuspected,
    };
  }
}

const fake = new FakeAssessor();
let shared: { key: string | undefined; grader: ClaudeRubricGrader } | undefined;

/** Whether this deployment may call Claude to grade, and if not, why. */
export function claudeAssessorStatus(
  env: Pick<Env, 'QUALITY_ASSESSOR' | 'ANTHROPIC_API_KEY'>,
): { enabled: true } | { enabled: false; reason: 'off' | 'no_key' } {
  if (env.QUALITY_ASSESSOR !== 'claude') return { enabled: false, reason: 'off' };
  if (env.ANTHROPIC_API_KEY === undefined || env.ANTHROPIC_API_KEY === '') {
    return { enabled: false, reason: 'no_key' };
  }
  return { enabled: true };
}

/**
 * One grader per process, so its call limit counts every call the process
 * makes. Null unless QUALITY_ASSESSOR=claude and a key is set.
 */
export function claudeGraderFor(
  env: Pick<Env, 'QUALITY_ASSESSOR' | 'ANTHROPIC_API_KEY'>,
): ClaudeRubricGrader | null {
  if (!claudeAssessorStatus(env).enabled) return null;
  if (shared === undefined || shared.key !== env.ANTHROPIC_API_KEY) {
    shared = {
      key: env.ANTHROPIC_API_KEY,
      grader: new ClaudeRubricGrader({ apiKey: env.ANTHROPIC_API_KEY }),
    };
  }
  return shared.grader;
}

/** The fake unless QUALITY_ASSESSOR=claude and a key is set. */
export function assessorFor(
  env: Pick<Env, 'QUALITY_ASSESSOR' | 'ANTHROPIC_API_KEY'>,
): AiAssessorPort {
  const grader = claudeGraderFor(env);
  return grader === null ? fake : new ClaudeAssessor(grader);
}

/** A failed Claude call falls back to the fake, so a page never breaks on it. */
export async function assessWithFallback(
  assessor: AiAssessorPort,
  work: WorkToAssess,
): Promise<AssessorGrade> {
  try {
    return await assessor.assess(work);
  } catch (error) {
    if (assessor.name === 'fake-v1' || !(error instanceof LlmError)) throw error;
    return fakeGrade(work);
  }
}
