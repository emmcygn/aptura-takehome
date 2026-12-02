import { ANTHROPIC_MAX_OUTPUT_TOKENS, LlmError, type LlmPort } from '@aptura/ports';
import { describe, expect, it, vi } from 'vitest';
import { checkOutput, cvOutputSchema } from '../output.js';
import { demoOutput } from '../reader.js';
import { cleanCvText } from '../text.js';
import { EVAL_CASES } from './cases.js';
import { confirmationFor, cost, planEval } from './plan.js';
import { runEval } from './run.js';
import { score } from './score.js';

/* These only test the eval's own code, and nothing is sent. They say nothing about accuracy. */

function setUp(over: Partial<Parameters<typeof runEval>[0]> = {}) {
  const lines: string[] = [];
  const generateObject = vi.fn((_input: unknown) => Promise.resolve(demoOutput('')));
  const createLlm = vi.fn(
    (_key: string, onUsage: (usage: { inputTokens: number; outputTokens: number }) => void) => ({
      generateObject: ((input: unknown) => {
        onUsage({ inputTokens: 100, outputTokens: 10 });
        return generateObject(input);
      }) as LlmPort['generateObject'],
    }),
  );
  const run = () =>
    runEval({
      argv: ['--paid'],
      apiKey: 'test-key-not-real',
      isTerminal: true,
      print: (line) => void lines.push(line),
      ask: () => Promise.resolve(confirmationFor(planEval())),
      createLlm,
      ...over,
    });
  return { run, lines, createLlm, generateObject };
}

describe('the eval', () => {
  it.each([
    ['there is no flag', { argv: [] }],
    ['there is another option', { argv: ['--paid', '--yes'] }],
    ['there is no key', { apiKey: undefined }],
    ['no person is there to confirm', { isTerminal: false }],
    ['the confirmation is only "yes"', { ask: () => Promise.resolve('yes') }],
  ])('sends nothing if %s, but always shows the plan', async (_name, over) => {
    const { run, lines, createLlm } = setUp(over);
    await run();
    expect(createLlm).not.toHaveBeenCalled();
    const text = lines.join('\n');
    expect(text).toMatch(/Model: claude-opus-5-5\nCalls: 10 /);
    expect(text).toMatch(/Maximum cost: \$\d+\.\d\d/);
    expect(text).toContain('Nothing was sent');
  });

  it('makes one call for each CV, never retries, and prints no CV text', async () => {
    const { run, lines, generateObject } = setUp();
    generateObject.mockRejectedValueOnce(new LlmError('rate_limited'));
    expect(await run()).toBe(1);
    expect(generateObject).toHaveBeenCalledTimes(EVAL_CASES.length);
    const text = lines.join('\n');
    expect(text).toContain('plain-clinical: failed (rate_limited)');
    expect(text).toContain('Reported use: 1000 input and 100 output tokens');
    expect(text).not.toMatch(/Robin|Fictional Trials|test-key/);
  });

  it('works out the maximum from the prices and limits', () => {
    const plan = planEval();
    expect(cost(1_000_000, 1_000_000)).toBe(24);
    expect(plan.calls).toBe(EVAL_CASES.length);
    expect(plan.maxOutputTokens).toBe(plan.calls * ANTHROPIC_MAX_OUTPUT_TOKENS);
    expect(plan.maxCost).toBeGreaterThanOrEqual(cost(plan.maxInputTokens, plan.maxOutputTokens));
  });

  it('uses 8 to 12 CVs, and expects only what they really say', () => {
    expect(EVAL_CASES.length).toBeGreaterThanOrEqual(8);
    expect(EVAL_CASES.length).toBeLessThanOrEqual(12);
    expect(new Set(EVAL_CASES.map(({ id }) => id)).size).toBe(EVAL_CASES.length);
    for (const { text, must, absent } of EVAL_CASES) {
      for (const email of text.match(/\S+@\S+/g) ?? []) expect(email).toMatch(/@example\.com$/);
      for (const field of absent) expect(must).not.toHaveProperty(field);
      for (const value of Object.values(must).flat()) {
        expect(text.toLowerCase().replace(/\s+/g, ' ')).toContain(value);
      }
    }
  });

  it('counts misses, mistakes, invented fields and wrong quotes', () => {
    const [test] = EVAL_CASES.filter(({ id }) => id === 'negation');
    if (test === undefined) throw new Error('missing case');
    const text = cleanCvText(test.text);
    const raw = cvOutputSchema.parse({
      ...demoOutput(''),
      skills: [
        { value: 'excel', quote: 'I use Excel' },
        { value: 'python', quote: 'I have not used Python' },
        { value: 'valuation', quote: 'An invented valuation quote' },
      ],
      credentials: [{ value: 'chartered accountant', quote: "I'm not a chartered accountant" }],
    });
    expect(score(test, text, raw, checkOutput(raw, text))).toEqual({
      found: 1,
      expected: 2,
      mistakes: ['skills', 'credentials'],
      invented: ['credentials'],
      quotes: 4,
      wrongQuotes: 1,
    });
  });
});
