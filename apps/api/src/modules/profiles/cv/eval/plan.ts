import { ANTHROPIC_MAX_OUTPUT_TOKENS, ANTHROPIC_MODEL } from '@aptura/ports';
import { z } from 'zod';
import { cvOutputSchema } from '../output.js';
import { CV_SYSTEM_PROMPT, cvPrompt } from '../reader.js';
import { cleanCvText } from '../text.js';
import { EVAL_CASES } from './cases.js';

/** US dollars per million tokens. Thinking counts as output. */
export const PRICES = { input: 4, output: 20 } as const;
/** For tokens the API adds around our request, such as for the output format. */
const OVERHEAD_TOKENS = 3_000;

export const cost = (input: number, output: number): number =>
  (input * PRICES.input + output * PRICES.output) / 1_000_000;

export interface EvalPlan {
  model: string;
  calls: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxCost: number;
}

/**
 * The most a run can cost. There's one call for each CV, with no retries, and
 * every call is assumed to use all its output tokens. It also counts every
 * UTF-8 byte as an input token, which is far more than usual.
 */
export function planEval(): EvalPlan {
  const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
  const fixed =
    bytes(CV_SYSTEM_PROMPT) +
    bytes(JSON.stringify(z.toJSONSchema(cvOutputSchema))) +
    OVERHEAD_TOKENS;
  const maxInputTokens = EVAL_CASES.reduce(
    (sum, { text }) => sum + fixed + bytes(cvPrompt(cleanCvText(text))),
    0,
  );
  const calls = EVAL_CASES.length;
  const maxOutputTokens = calls * ANTHROPIC_MAX_OUTPUT_TOKENS;
  return {
    model: ANTHROPIC_MODEL,
    calls,
    maxInputTokens,
    maxOutputTokens,
    maxCost: Math.ceil(cost(maxInputTokens, maxOutputTokens) * 100) / 100,
  };
}

export function describePlan(plan: EvalPlan): string {
  return [
    'CV eval, using made-up CVs only',
    `Model: ${plan.model}`,
    `Calls: ${plan.calls} (one for each CV, with no retries)`,
    `Most input tokens: ${plan.maxInputTokens}`,
    `Most output tokens, including thinking: ${plan.maxOutputTokens}`,
    `Maximum cost: $${plan.maxCost.toFixed(2)}`,
  ].join('\n');
}

/** Must be typed exactly, so a run can't cost more than the person agreed to. */
export const confirmationFor = (plan: EvalPlan): string =>
  `run ${plan.calls} calls for up to $${plan.maxCost.toFixed(2)}`;
