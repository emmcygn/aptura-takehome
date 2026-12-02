import { createInterface } from 'node:readline/promises';
import { readCvEvalKey } from '@aptura/config';
import { AnthropicLlm, LlmError, type LlmPort } from '@aptura/ports';
import { checkOutput, cvOutputSchema, type CvOutput } from '../output.js';
import { CV_SYSTEM_PROMPT, cvPrompt } from '../reader.js';
import { cleanCvText } from '../text.js';
import { EVAL_CASES } from './cases.js';
import { confirmationFor, cost, describePlan, planEval } from './plan.js';
import { score } from './score.js';

/*
 * The CV eval. See docs/cv-parser.md before running it.
 *
 * Without `--paid`, it only prints the plan. With `--paid`, it also needs a
 * terminal, a typed confirmation and CV_EVAL_API_KEY. It never reads an .env
 * file, ANTHROPIC_API_KEY or a saved login. It prints scores, not CV text or
 * what the model said.
 */

interface RunDeps {
  argv: readonly string[];
  apiKey: string | undefined;
  isTerminal: boolean;
  print: (line: string) => void;
  ask: (question: string) => Promise<string>;
  createLlm: (
    apiKey: string,
    onUsage: (usage: { inputTokens: number; outputTokens: number }) => void,
  ) => LlmPort;
}

/** Returns an exit code. Makes no calls unless every check passes. */
export async function runEval(deps: RunDeps): Promise<number> {
  const { argv, apiKey, print } = deps;
  const plan = planEval();
  print(describePlan(plan));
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
  const wanted = confirmationFor(plan);
  if ((await deps.ask(`Type "${wanted}" to continue: `)) !== wanted) {
    print('Nothing was sent.');
    return 1;
  }

  const used = { input: 0, output: 0 };
  const llm = deps.createLlm(apiKey, ({ inputTokens, outputTokens }) => {
    used.input += inputTokens;
    used.output += outputTokens;
  });
  const totals = { found: 0, expected: 0, mistakes: 0, invented: 0, quotes: 0, wrongQuotes: 0 };
  let failed = 0;
  for (const test of EVAL_CASES) {
    const text = cleanCvText(test.text);
    const started = performance.now();
    const time = () => `${((performance.now() - started) / 1000).toFixed(1)}s`;
    try {
      const raw: CvOutput = await llm.generateObject({
        purpose: 'cv_eval',
        system: CV_SYSTEM_PROMPT,
        prompt: cvPrompt(text),
        schema: cvOutputSchema,
      });
      const result = score(test, text, raw, checkOutput(raw, text));
      totals.found += result.found;
      totals.expected += result.expected;
      totals.mistakes += result.mistakes.length;
      totals.invented += result.invented.length;
      totals.quotes += result.quotes;
      totals.wrongQuotes += result.wrongQuotes;
      print(
        `${test.id}: found ${result.found}/${result.expected}, ` +
          `mistakes [${result.mistakes.join(', ')}], should be empty [${result.invented.join(', ')}], ` +
          `wrong quotes ${result.wrongQuotes}/${result.quotes}, ${time()}`,
      );
    } catch (error) {
      failed += 1;
      print(
        `${test.id}: failed (${error instanceof LlmError ? error.code : 'unexpected'}), ${time()}`,
      );
    }
  }
  print(
    `Total: found ${totals.found}/${totals.expected}, mistakes ${totals.mistakes}, ` +
      `fields that should be empty ${totals.invented}, ` +
      `wrong quotes ${totals.wrongQuotes}/${totals.quotes}, failed calls ${failed}/${plan.calls}`,
  );
  print(
    `Reported use: ${used.input} input and ${used.output} output tokens, about ` +
      `$${cost(used.input, used.output).toFixed(4)}. A call with no reply may still be billed, ` +
      'so check the Anthropic bill.',
  );
  print('This is a small made-up set, so it can’t show how accurate this is on real CVs.');
  return failed > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  process.exitCode = await runEval({
    argv: process.argv.slice(2),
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
    createLlm: (apiKey, onUsage) => new AnthropicLlm({ apiKey, onUsage }),
  });
}
