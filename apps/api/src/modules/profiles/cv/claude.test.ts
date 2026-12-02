import { AnthropicLlm, LlmError, type LlmPort } from '@aptura/ports';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../../core/logger.js';
import {
  CLAUDE_CV_MAX_TOKENS,
  CLAUDE_CV_MODEL,
  CLAUDE_CV_SYSTEM_PROMPT,
  ClaudeCvReader,
  claudeCvLlm,
  logFallback,
  toTaxonomy,
  type ClaudeCvOutput,
  type ClaudeFallbackReason,
} from './claude.js';
import { cvMode, demoOutput, isModelVersion, PARSER_VERSIONS, readClaudeCv } from './reader.js';
import { cleanCvText } from './text.js';

/*
 * Nothing here calls Anthropic. The model is either a fake `LlmPort`, or the
 * real SDK client with a fake `fetch`. Everything in the CV is made up.
 */

const SECRET = 'Zebulon Madeupname';
const TEXT = cleanCvText(`${SECRET}
Senior financial analyst
I have 9 years of experience.
Skills: Microsoft Excel, SQL, valuation, basket weaving
Fields: financial services`);

const empty: ClaudeCvOutput = {
  headline: null,
  summary: null,
  yearsExperience: null,
  skills: [],
  domains: [],
};

const reply = (over: Partial<ClaudeCvOutput> = {}): ClaudeCvOutput => ({ ...empty, ...over });

function setUp(generate: () => Promise<unknown>, options: { maxCalls?: number } = {}) {
  const generateObject = vi.fn(generate);
  const warnings: ClaudeFallbackReason[] = [];
  const reader = new ClaudeCvReader({
    llm: { generateObject } as LlmPort,
    retryDelayMs: 0,
    ...options,
  });
  const warn = (fields: { reason: ClaudeFallbackReason }) => warnings.push(fields.reason);
  return { reader, generateObject, warnings, read: () => reader.read(TEXT, warn) };
}

/** The real SDK client, answering from `respond` instead of the network. */
function sdkReader(respond: () => Promise<Response>, timeoutMs = 1_000) {
  const sent: RequestInit[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    sent.push(init ?? {});
    return respond();
  });
  const llm = new AnthropicLlm({
    apiKey: 'test-key-not-real',
    model: CLAUDE_CV_MODEL,
    maxOutputTokens: CLAUDE_CV_MAX_TOKENS,
    timeoutMs,
    fetch: fetch as typeof globalThis.fetch,
  });
  return { reader: new ClaudeCvReader({ llm, retryDelayMs: 0 }), fetch, sent };
}

const message = (text: string) =>
  new Response(
    JSON.stringify({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: CLAUDE_CV_MODEL,
      content: [
        { type: 'thinking', thinking: '', signature: 'x' },
        { type: 'text', text, citations: null },
      ],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 900, output_tokens: 120 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

const values = (items: readonly { value: string }[]) => items.map(({ value }) => value);

describe('claude mode', () => {
  const env = { LLM_PROVIDER: 'fake', DEMO_DEPLOYMENT_ID: undefined } as const;

  it('is on without a provider, and in production only on the AWS demo', () => {
    expect(cvMode({ ...env, CV_PARSING: 'claude', NODE_ENV: 'development' })).toBe('claude');
    expect(cvMode({ ...env, CV_PARSING: 'claude', NODE_ENV: 'production' })).toBeNull();
    expect(
      cvMode({
        ...env,
        CV_PARSING: 'claude',
        NODE_ENV: 'production',
        DEMO_DEPLOYMENT_ID: 'a'.repeat(64),
      }),
    ).toBe('claude');
  });

  it('labels a fallback as demo suggestions', () => {
    expect(isModelVersion(PARSER_VERSIONS.claude)).toBe(true);
    expect(isModelVersion(PARSER_VERSIONS.anthropic)).toBe(true);
    expect(isModelVersion(PARSER_VERSIONS.demo)).toBe(false);
  });
});

describe('taxonomy filtering', () => {
  it('maps aliases to our terms, and drops anything not on the list', () => {
    const output = toTaxonomy(
      reply({
        skills: [
          { value: 'Microsoft Excel', quote: 'Microsoft Excel' },
          { value: 'basket weaving', quote: 'basket weaving' },
          { value: 'SQL', quote: 'SQL' },
          { value: 'sql', quote: 'SQL' },
          // A real term, but a field, not a skill.
          { value: 'finance', quote: 'financial services' },
        ],
        domains: [
          { value: 'Financial Services', quote: 'financial services' },
          { value: 'space travel', quote: 'Fields' },
        ],
      }),
    );
    expect(values(output.skills)).toEqual(['excel', 'sql']);
    expect(values(output.domains)).toEqual(['finance']);
    expect(output).toMatchObject({ credentials: [], experience: [], education: [] });
  });

  it('keeps only terms whose quotes are in the CV, through the same checks as the demo', async () => {
    const { read } = setUp(async () =>
      reply({
        headline: { quote: 'Senior financial analyst' },
        yearsExperience: { value: 9, quote: 'I have 9 years of experience.' },
        skills: [
          { value: 'excel', quote: 'Microsoft Excel' },
          { value: 'valuation', quote: 'valuation' },
          { value: 'python', quote: 'Python' },
          { value: 'basket weaving', quote: 'basket weaving' },
        ],
        domains: [{ value: 'finance', quote: 'financial services' }],
      }),
    );
    const { output, version, fallback } = await read();
    expect(version).toBe(PARSER_VERSIONS.claude);
    expect(fallback).toBeUndefined();
    expect(values(output.skills)).toEqual(['excel', 'valuation', 'python']);

    const { profile } = await readClaudeCv(setUp(async () => output).reader, () => {}, TEXT);
    // Python isn't in the CV, so its quote is removed.
    expect(values(profile.skills)).toEqual(['excel', 'valuation']);
    expect(values(profile.domains)).toEqual(['finance']);
    expect(profile.yearsExperience?.value).toBe(9);
    expect(profile.headline?.value).toBe('Senior financial analyst');
  });

  it('asks the small model for listed terms, with the CV only as marked data', async () => {
    const { reader, sent } = sdkReader(async () => message(JSON.stringify(empty)));
    await reader.read(TEXT, () => {});
    const body = JSON.parse(sent[0]?.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 2_048,
      system: CLAUDE_CV_SYSTEM_PROMPT,
      output_config: { effort: 'low', format: { type: 'json_schema' } },
    });
    expect(CLAUDE_CV_SYSTEM_PROMPT).not.toContain(SECRET);
    expect(CLAUDE_CV_SYSTEM_PROMPT).toContain('financial modelling');
    const [user] = body['messages'] as { content: string }[];
    expect(user?.content.split('\n')[0]).toMatch(/^CV-[0-9a-f-]{36}$/);
  });
});

describe('fallback to the demo reader', () => {
  it('uses it, without a call, when there is no key', async () => {
    expect(claudeCvLlm(undefined)).toBeNull();
    expect(claudeCvLlm('')).toBeNull();
    const warnings: ClaudeFallbackReason[] = [];
    const reader = new ClaudeCvReader({ llm: null });
    const result = await reader.read(TEXT, ({ reason }) => warnings.push(reason));
    expect(result).toEqual({
      output: demoOutput(TEXT),
      version: PARSER_VERSIONS.demo,
      fallback: 'no_key',
    });
    expect(warnings).toEqual(['no_key']);
  });

  it.each(['refused', 'truncated', 'rejected', 'bad_output'] as const)(
    'uses it after %s, without a retry',
    async (code) => {
      const { read, generateObject, warnings } = setUp(async () => {
        throw new LlmError(code);
      });
      const result = await read();
      expect(result.version).toBe(PARSER_VERSIONS.demo);
      expect(result.output).toEqual(demoOutput(TEXT));
      expect(generateObject).toHaveBeenCalledTimes(1);
      expect(warnings).toEqual([code]);
    },
  );

  it('uses it after an unexpected error', async () => {
    const { read, warnings } = setUp(async () => {
      throw new TypeError(SECRET);
    });
    expect((await read()).fallback).toBe('unexpected');
    expect(warnings).toEqual(['unexpected']);
  });

  it('retries a temporary problem once, then uses it', async () => {
    const { read, generateObject, warnings } = setUp(async () => {
      throw new LlmError('rate_limited');
    });
    expect((await read()).fallback).toBe('rate_limited');
    expect(generateObject).toHaveBeenCalledTimes(2);
    expect(warnings).toEqual(['rate_limited']);
  });

  it('keeps the answer when the retry works', async () => {
    let calls = 0;
    const { read, warnings } = setUp(async () => {
      calls += 1;
      if (calls === 1) throw new LlmError('unavailable');
      return reply({ skills: [{ value: 'sql', quote: 'SQL' }] });
    });
    const result = await read();
    expect(result.version).toBe(PARSER_VERSIONS.claude);
    expect(values(result.output.skills)).toEqual(['sql']);
    expect(warnings).toEqual([]);
  });

  it('stops calling Claude after the call limit', async () => {
    const { reader, generateObject } = setUp(async () => reply(), { maxCalls: 1 });
    const reasons: ClaudeFallbackReason[] = [];
    const warn = ({ reason }: { reason: ClaudeFallbackReason }) => reasons.push(reason);
    expect((await reader.read(TEXT, warn)).version).toBe(PARSER_VERSIONS.claude);
    expect((await reader.read(TEXT, warn)).fallback).toBe('budget');
    expect(generateObject).toHaveBeenCalledTimes(1);
    expect(reasons).toEqual(['budget']);
  });

  it('times out each attempt, retries once, then uses it', async () => {
    const { reader, fetch } = sdkReader(() => new Promise<Response>(() => {}), 50);
    const reasons: ClaudeFallbackReason[] = [];
    const result = await reader.read(TEXT, ({ reason }) => reasons.push(reason));
    expect(result.fallback).toBe('timeout');
    expect(result.version).toBe(PARSER_VERSIONS.demo);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(reasons).toEqual(['timeout']);
  });

  it('uses it when the reply is not JSON, or not the right shape', async () => {
    for (const text of ['{"skills": [', 'Sure! Here are the skills: SQL', '{"skills": "SQL"}']) {
      const { reader, fetch } = sdkReader(async () => message(text));
      const reasons: ClaudeFallbackReason[] = [];
      const result = await reader.read(TEXT, ({ reason }) => reasons.push(reason));
      expect(result.fallback).toBe('bad_output');
      expect(result.output).toEqual(demoOutput(TEXT));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(reasons).toEqual(['bad_output']);
    }
  });
});

describe('logs', () => {
  it('never contain CV text, the reply or a provider error', async () => {
    const lines: string[] = [];
    const log = createLogger('worker', { write: (line: string) => void lines.push(line) });
    const parseId = '00000000-0000-4000-8000-000000000001';
    // An error body and a bad reply that both repeat the CV.
    for (const respond of [
      async () =>
        new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: TEXT },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      async () => message(`not JSON: ${TEXT}`),
      async () => {
        throw new Error(TEXT);
      },
    ]) {
      const { reader } = sdkReader(respond);
      await readClaudeCv(reader, logFallback(log, parseId), TEXT);
    }
    await readClaudeCv(new ClaudeCvReader({ llm: null }), logFallback(log, parseId), TEXT);
    const all = lines.join('');
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      const entry = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(entry).sort()).toEqual(
        ['level', 'model', 'msg', 'parseId', 'reason', 'service', 'time'].sort(),
      );
    }
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain('Senior financial analyst');
    expect(all).not.toContain('basket weaving');
  });
});
