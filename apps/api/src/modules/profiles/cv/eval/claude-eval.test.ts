import { LlmError, type LlmPort, type LlmUsage } from '@aptura/ports';
import { describe, expect, it, vi } from 'vitest';
import { isKnownTerm } from '../../../../talent/taxonomy/index.js';
import { CLAUDE_CV_MAX_TOKENS, claudeCost } from '../claude.js';
import { checkOutput } from '../output.js';
import { demoOutput } from '../reader.js';
import { cleanCvText } from '../text.js';
import { EVAL_CASES } from './cases.js';
import { CLAUDE_EXPECTED } from './claude-cases.js';
import { claudeConfirmationFor, countTerms, planClaudeEval, runClaudeEval } from './claude-eval.js';

/* These only test the eval's own code. Nothing is sent, and they say nothing about accuracy. */

function setUp(over: Partial<Parameters<typeof runClaudeEval>[0]> = {}) {
  const lines: string[] = [];
  /** Records each call. Tests make it fail. */
  const generateObject = vi.fn((_input: { prompt: string }): Promise<void> => Promise.resolve());
  const createLlm = vi.fn((_key: string, onUsage: (usage: LlmUsage) => void) => ({
    generateObject: (async (input: { prompt: string }) => {
      onUsage({ inputTokens: 1_000, outputTokens: 100 });
      // Like the demo reader: every listed term, quoted from the CV.
      const { headline, summary, yearsExperience, skills, domains } = demoOutput(input.prompt);
      await generateObject(input);
      return { headline, summary, yearsExperience, skills, domains };
    }) as unknown as LlmPort['generateObject'],
  }));
  const run = () =>
    runClaudeEval({
      argv: ['--paid'],
      apiKey: 'test-key-not-real',
      isTerminal: true,
      print: (line) => void lines.push(line),
      ask: () => Promise.resolve(claudeConfirmationFor(planClaudeEval())),
      createLlm,
      ...over,
    });
  return { run, lines, createLlm, generateObject };
}

describe('the claude eval', () => {
  it.each([
    ['there is no flag', { argv: [] }],
    ['there is another option', { argv: ['--paid', '--yes'] }],
    ['there is no key', { apiKey: undefined }],
    ['no person is there to confirm', { isTerminal: false }],
    ['the confirmation is only "yes"', { ask: () => Promise.resolve('yes') }],
  ])('sends nothing if %s, but shows the plan and the demo scores', async (_name, over) => {
    const { run, lines, createLlm } = setUp(over);
    await run();
    expect(createLlm).not.toHaveBeenCalled();
    const text = lines.join('\n');
    expect(text).toMatch(/Model: claude-haiku-5-5\nCalls: up to 20 /);
    expect(text).toMatch(/Maximum cost: \$0\.\d\d/);
    expect(text).toMatch(/Demo reader, for comparison \(free\): precision \d+%, recall \d+%/);
    expect(text).toContain('Nothing was sent');
  });

  it('reports precision, recall and token cost, and prints no CV text or key', async () => {
    const { run, lines, generateObject } = setUp();
    expect(await run()).toBe(0);
    expect(generateObject).toHaveBeenCalledTimes(EVAL_CASES.length);
    const text = lines.join('\n');
    expect(text).toMatch(/Claude \(10 CVs answered\): precision \d+%, recall \d+%, years right/);
    expect(text).toContain('Fallbacks: 0/10');
    expect(text).toContain('Reported use: 10 replies, 10000 input and 1000 output tokens');
    expect(text).not.toMatch(/Robin|Fictional Trials|test-key/);
  });

  it('reports a fallback instead of scoring it, and retries once', async () => {
    const { run, lines, generateObject } = setUp();
    generateObject
      .mockRejectedValueOnce(new LlmError('timeout'))
      .mockRejectedValueOnce(new LlmError('timeout'))
      .mockRejectedValueOnce(new LlmError('refused'));
    expect(await run()).toBe(1);
    const text = lines.join('\n');
    expect(text).toContain('plain-clinical: fell back to demo suggestions (timeout)');
    expect(text).toContain('sparse: fell back to demo suggestions (refused)');
    expect(text).toContain('Fallbacks: 2/10');
  });

  it('keeps the most it can cost well under the $10 budget', () => {
    const plan = planClaudeEval();
    expect(plan.calls).toBe(EVAL_CASES.length * 2);
    expect(plan.maxOutputTokens).toBe(plan.calls * CLAUDE_CV_MAX_TOKENS);
    expect(plan.maxCost).toBeGreaterThanOrEqual(
      claudeCost(plan.maxInputTokens, plan.maxOutputTokens),
    );
    expect(plan.maxCost).toBeLessThan(1);
    expect(claudeCost(1_000_000, 1_000_000)).toBeCloseTo(0.6);
  });

  it('expects only real taxonomy terms that each CV names', () => {
    expect(Object.keys(CLAUDE_EXPECTED).sort()).toEqual(EVAL_CASES.map(({ id }) => id).sort());
    for (const { id, text } of EVAL_CASES) {
      const want = CLAUDE_EXPECTED[id];
      if (want === undefined) throw new Error(id);
      for (const term of want.skills) expect(isKnownTerm(term, 'skill')).toBe(true);
      for (const term of want.domains) expect(isKnownTerm(term, 'domain')).toBe(true);
      for (const term of want.optional) {
        expect(isKnownTerm(term, 'skill') || isKnownTerm(term, 'domain')).toBe(true);
      }
      if (want.years !== null) expect(text).toContain(`${want.years} years`);
    }
  });

  it('counts hits, extras and years', () => {
    const want = CLAUDE_EXPECTED['negation'];
    const test = EVAL_CASES.find(({ id }) => id === 'negation');
    if (want === undefined || test === undefined) throw new Error('missing case');
    const text = cleanCvText(test.text);
    const profile = checkOutput(
      {
        ...demoOutput(''),
        skills: [
          { value: 'excel', quote: 'I use Excel' },
          { value: 'python', quote: 'I have not used Python' },
          { value: 'financial analysis', quote: 'Financial analyst' },
        ],
      },
      text,
    );
    expect(countTerms(want, profile)).toEqual({
      hits: 1,
      extra: 1,
      expected: 2,
      yearsRight: true,
    });
  });
});
