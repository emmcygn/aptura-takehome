import { Buffer } from 'node:buffer';
import { createInterface } from 'node:readline/promises';
import { readCvEvalKey } from '@aptura/config';
import type { LlmPort, LlmUsage } from '@aptura/ports';
import { z } from 'zod';
import type { ParsedProfile } from '../../../../talent/types.js';
import {
  CLAUDE_CV_ATTEMPTS,
  CLAUDE_CV_MAX_TOKENS,
  CLAUDE_CV_MODEL,
  CLAUDE_CV_SYSTEM_PROMPT,
  ClaudeCvReader,
  claudeCost,
  claudeCvLlm,
  claudeCvSchema,
  type ClaudeFallbackReason,
} from '../claude.js';
import { checkOutput } from '../output.js';
import { cvPrompt, demoOutput } from '../reader.js';
import { cleanCvText } from '../text.js';
import { EVAL_CASES } from './cases.js';
import { CLAUDE_EXPECTED, type ClaudeExpectation } from './claude-cases.js';

/*
 * `pnpm cv:eval`: the `CV_PARSING=claude` reader on ten made-up CVs. See
 * docs/cv-parser.md before running it.
 *
 * Without `--paid` it prints the plan and the demo reader's scores, and sends
 * nothing. With `--paid` it also needs a terminal, a typed confirmation and
 * CV_EVAL_API_KEY, which only the person running it sets. It never reads an
 * env file, ANTHROPIC_API_KEY or a saved login, and prints scores, not CV text.
 */

/** For tokens the API adds around our request, such as for the output format. */
const OVERHEAD_TOKENS = 3_000;

export interface ClaudeEvalPlan {
  model: string;
  /** Most calls: one for each CV, and one retry each. */
  calls: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxCost: number;
}

/** The most a run can cost. Counts every UTF-8 byte as a token, which is far more than usual. */
export function planClaudeEval(): ClaudeEvalPlan {
  const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
  const fixed =
    bytes(CLAUDE_CV_SYSTEM_PROMPT) +
    bytes(JSON.stringify(z.toJSONSchema(claudeCvSchema))) +
    OVERHEAD_TOKENS;
  const perAttempt = EVAL_CASES.reduce(
    (sum, { text }) => sum + fixed + bytes(cvPrompt(cleanCvText(text))),
    0,
  );
  const calls = EVAL_CASES.length * CLAUDE_CV_ATTEMPTS;
  const maxInputTokens = perAttempt * CLAUDE_CV_ATTEMPTS;
  const maxOutputTokens = calls * CLAUDE_CV_MAX_TOKENS;
  return {
    model: CLAUDE_CV_MODEL,
    calls,
    maxInputTokens,
    maxOutputTokens,
    maxCost: Math.ceil(claudeCost(maxInputTokens, maxOutputTokens) * 100) / 100,
  };
}

export const claudeConfirmationFor = (plan: ClaudeEvalPlan): string =>
  `run up to ${plan.calls} calls for up to $${plan.maxCost.toFixed(2)}`;

export interface Counts {
  /** Expected terms that were suggested. */
  hits: number;
  /** Suggested terms that are neither expected nor optional. */
  extra: number;
  expected: number;
  yearsRight: boolean;
}

/** Scores what the expert would see, after our quote and taxonomy checks. */
export function countTerms(want: ClaudeExpectation, profile: ParsedProfile): Counts {
  let hits = 0;
  let extra = 0;
  for (const kind of ['skills', 'domains'] as const) {
    const got = new Set(profile[kind].map(({ value }) => value));
    hits += want[kind].filter((term) => got.has(term)).length;
    extra += [...got].filter(
      (term) => !want[kind].includes(term) && !want.optional.includes(term),
    ).length;
  }
  return {
    hits,
    extra,
    expected: want.skills.length + want.domains.length,
    yearsRight: (profile.yearsExperience?.value ?? null) === want.years,
  };
}

const ratio = (top: number, bottom: number) =>
  bottom === 0 ? 'n/a' : `${((100 * top) / bottom).toFixed(0)}%`;

function summarise(name: string, all: readonly Counts[]): string {
  const sum = (pick: (count: Counts) => number) => all.reduce((total, c) => total + pick(c), 0);
  const hits = sum((c) => c.hits);
  return (
    `${name}: precision ${ratio(hits, hits + sum((c) => c.extra))}, ` +
    `recall ${ratio(
      hits,
      sum((c) => c.expected),
    )}, ` +
    `years right ${sum((c) => (c.yearsRight ? 1 : 0))}/${all.length}`
  );
}

const expectationFor = (id: string): ClaudeExpectation => {
  const want = CLAUDE_EXPECTED[id];
  if (want === undefined) throw new Error(`No expected terms for ${id}`);
  return want;
};

export interface ClaudeEvalDeps {
  argv: readonly string[];
  apiKey: string | undefined;
  isTerminal: boolean;
  print: (line: string) => void;
  ask: (question: string) => Promise<string>;
  createLlm: (apiKey: string, onUsage: (usage: LlmUsage) => void) => LlmPort;
}

/** Returns an exit code. Makes no calls unless every check passes. */
export async function runClaudeEval(deps: ClaudeEvalDeps): Promise<number> {
  const { argv, apiKey, print } = deps;
  const plan = planClaudeEval();
  print('CV eval for CV_PARSING=claude, using made-up CVs only');
  print(`Model: ${plan.model}`);
  print(
    `Calls: up to ${plan.calls} (one for each of ${EVAL_CASES.length} CVs, and one retry each)`,
  );
  print(`Most input tokens: ${plan.maxInputTokens}`);
  print(`Most output tokens, including thinking: ${plan.maxOutputTokens}`);
  print(`Maximum cost: $${plan.maxCost.toFixed(2)}`);
  const demo = EVAL_CASES.map(({ id, text }) => {
    const clean = cleanCvText(text);
    return countTerms(expectationFor(id), checkOutput(demoOutput(clean), clean));
  });
  print(summarise('Demo reader, for comparison (free)', demo));

  if (argv.some((arg) => arg !== '--paid')) {
    print('Nothing was sent. The only option is --paid.');
    return 2;
  }
  if (!argv.includes('--paid')) {
    print('Nothing was sent. To run it and pay for it, add --paid.');
    return 0;
  }
  if (apiKey === undefined || apiKey === '') {
    print('Nothing was sent. Set CV_EVAL_API_KEY for this one command.');
    return 2;
  }
  if (!deps.isTerminal) {
    print('Nothing was sent. A person must confirm this in a terminal.');
    return 2;
  }
  const wanted = claudeConfirmationFor(plan);
  if ((await deps.ask(`Type "${wanted}" to continue: `)) !== wanted) {
    print('Nothing was sent.');
    return 1;
  }

  const used = { input: 0, output: 0, calls: 0 };
  const llm = deps.createLlm(apiKey, ({ inputTokens, outputTokens }) => {
    used.input += inputTokens;
    used.output += outputTokens;
    used.calls += 1;
  });
  const reader = new ClaudeCvReader({ llm, maxCalls: plan.calls });
  const scored: Counts[] = [];
  let fallbacks = 0;
  for (const test of EVAL_CASES) {
    const text = cleanCvText(test.text);
    const started = performance.now();
    const time = () => `${((performance.now() - started) / 1000).toFixed(1)}s`;
    let reason: ClaudeFallbackReason | undefined;
    const { output, fallback } = await reader.read(text, (fields) => {
      reason = fields.reason;
    });
    if (fallback !== undefined) {
      fallbacks += 1;
      print(`${test.id}: fell back to demo suggestions (${reason ?? fallback}), ${time()}`);
      continue;
    }
    const counts = countTerms(expectationFor(test.id), checkOutput(output, text));
    scored.push(counts);
    print(
      `${test.id}: ${counts.hits}/${counts.expected} expected, ${counts.extra} extra, ` +
        `years ${counts.yearsRight ? 'right' : 'wrong'}, ${time()}`,
    );
  }
  print(summarise(`Claude (${scored.length} CVs answered)`, scored));
  print(`Fallbacks: ${fallbacks}/${EVAL_CASES.length}`);
  print(
    `Reported use: ${used.calls} replies, ${used.input} input and ${used.output} output tokens, ` +
      `about $${claudeCost(used.input, used.output).toFixed(4)}. A call with no reply may still ` +
      'be billed, so check the Anthropic bill.',
  );
  print('This is a small made-up set, so it can’t show how accurate this is on real CVs.');
  return fallbacks > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  process.exitCode = await runClaudeEval({
    argv: process.argv.slice(2).filter((arg) => arg !== '--'),
    apiKey: readCvEvalKey(),
    isTerminal: process.stdin.isTTY && process.stdout.isTTY,
    print: (line) => console.log(line),
    ask: async (question) => {
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return (await prompt.question(question)).trim();
      } finally {
        prompt.close();
      }
    },
    createLlm: (apiKey, onUsage) => {
      const llm = claudeCvLlm(apiKey, onUsage);
      if (llm === null) throw new Error('No key');
      return llm;
    },
  });
}
