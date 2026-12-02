import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildContainer } from '../container.js';
import { LlmError } from '../llm-error.js';
import { testEnv } from '../test-env.js';
import { AnthropicLlm, registerAnthropicLlm, type LlmUsage } from './anthropic-llm.js';

/*
 * These use the real SDK with a fake `fetch`, so nothing is sent anywhere.
 * SECRET is text from a made-up CV. It must never be in an error.
 */

const SECRET = 'PRIVATE-CV-TEXT';
const KEY = 'test-key-not-real';
const schema = z.strictObject({ name: z.string().max(20), note: z.string().nullable() });

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };

const message = (over: Record<string, unknown> = {}, text = '{"name":"ok","note":null}') => ({
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [
    { type: 'thinking', thinking: '', signature: 'x' },
    { type: 'text', text, citations: null },
  ],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 12, output_tokens: 34 },
  ...over,
});

function setUp(reply: Reply | (() => Promise<Response>), timeoutMs = 1_000) {
  const sent: { url: string; init: RequestInit }[] = [];
  const usage: LlmUsage[] = [];
  const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    if (typeof reply === 'function') return reply();
    return new Response(JSON.stringify(reply.body ?? message()), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json', ...reply.headers },
    });
  });
  const llm = new AnthropicLlm({
    apiKey: KEY,
    fetch: fetch as typeof globalThis.fetch,
    timeoutMs,
    onUsage: (value) => usage.push(value),
  });
  const call = () =>
    llm.generateObject({ purpose: 'test', system: 'Rules', prompt: SECRET, schema });
  return { llm, call, fetch, sent, usage };
}

async function failure(promise: Promise<unknown>): Promise<LlmError> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(LlmError);
  const found = error as LlmError;
  const everything = `${found.message} ${found.stack ?? ''} ${JSON.stringify(found)}`;
  expect(everything).not.toContain(SECRET);
  expect(everything).not.toContain(KEY);
  expect(found.cause).toBeUndefined();
  return found;
}

afterEach(() => vi.unstubAllEnvs());

describe('AnthropicLlm', () => {
  it('sends one structured request with no tools, fallbacks or citations', async () => {
    const { call, sent, usage } = setUp({});
    await expect(call()).resolves.toEqual({ name: 'ok', note: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('https://api.anthropic.com/v1/messages');
    const body = JSON.parse(sent[0]?.init.body as string) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      'max_tokens',
      'messages',
      'model',
      'output_config',
      'system',
      'thinking',
    ]);
    expect(body).toMatchObject({
      model: 'claude-opus-5-5',
      system: 'Rules',
      messages: [{ role: 'user', content: SECRET }],
      thinking: { type: 'adaptive' },
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: { additionalProperties: false } },
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/citations|fallbacks|"maxLength":/);
    expect(new Headers(sent[0]?.init.headers).get('anthropic-beta')).toBeNull();
    expect(usage).toEqual([{ inputTokens: 12, outputTokens: 34 }]);
  });

  it('uses the model and output limit it is given', async () => {
    const sent: RequestInit[] = [];
    const llm = new AnthropicLlm({
      apiKey: KEY,
      model: 'claude-haiku-5-5',
      maxOutputTokens: 2_048,
      fetch: (async (_url: unknown, init?: RequestInit) => {
        sent.push(init ?? {});
        return new Response(JSON.stringify(message()), {
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof globalThis.fetch,
    });
    await llm.generateObject({ purpose: 'test', system: 'Rules', prompt: SECRET, schema });
    const body = JSON.parse(sent[0]?.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 2_048 });
  });

  it('ignores environment settings that could redirect or log a CV', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://elsewhere.example.com');
    vi.stubEnv('ANTHROPIC_LOG', 'debug');
    vi.stubEnv('ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE', 'full');
    const spies = (['log', 'info', 'debug', 'warn', 'error'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    const { call, sent } = setUp({});
    await call();
    expect(sent[0]?.url).toBe('https://api.anthropic.com/v1/messages');
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it.each([
    ['refusal', 'refused'],
    ['max_tokens', 'truncated'],
    ['model_context_window_exceeded', 'truncated'],
    ['stop_sequence', 'bad_output'],
    ['tool_use', 'bad_output'],
    ['pause_turn', 'bad_output'],
  ])('checks stop reason %s before it reads any output', async (stop, code) => {
    // The text is valid, so only the stop reason can refuse it.
    const { call, fetch, usage } = setUp({ body: message({ stop_reason: stop }) });
    expect(await failure(call())).toMatchObject({ code, retryable: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    // It still cost money.
    expect(usage).toHaveLength(1);
  });

  it.each([
    ['not JSON', `{"name": "${SECRET}`],
    ['the wrong shape', `{"name":"${SECRET.repeat(3)}","note":null}`],
    ['extra fields', `{"name":"a","note":null,"extra":"${SECRET}"}`],
  ])('refuses output that is %s, without repeating it', async (_name, text) => {
    const { call } = setUp({ body: message({}, text) });
    expect(await failure(call())).toMatchObject({ code: 'bad_output', retryable: false });
  });

  it('refuses output with no text', async () => {
    const { call } = setUp({ body: message({ content: [] }) });
    expect(await failure(call())).toMatchObject({ code: 'bad_output' });
  });

  it.each([
    [400, 'rejected', false],
    [401, 'rejected', false],
    [403, 'rejected', false],
    [404, 'rejected', false],
    [413, 'rejected', false],
    [408, 'timeout', true],
    [429, 'rate_limited', true],
    [500, 'unavailable', true],
    [503, 'unavailable', true],
    [529, 'unavailable', true],
  ])('maps HTTP %i to %s and never retries inside the call', async (status, code, retryable) => {
    const { call, fetch } = setUp({
      status,
      body: { type: 'error', error: { type: 'some_error', message: SECRET } },
      headers: { 'retry-after': '0' },
    });
    expect(await failure(call())).toMatchObject({ code, retryable });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports a network failure without its details', async () => {
    const { call, fetch } = setUp(() => Promise.reject(new TypeError(SECRET)));
    expect(await failure(call())).toMatchObject({ code: 'network', retryable: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('stops waiting when the body never finishes', async () => {
    const stalled = () =>
      Promise.resolve(
        new Response(new ReadableStream({ start() {} }), {
          headers: { 'content-type': 'application/json' },
        }),
      );
    const { call } = setUp(stalled, 50);
    expect(await failure(call())).toMatchObject({ code: 'timeout', retryable: true });
  });

  it('stops waiting when no reply comes', async () => {
    const { call, fetch } = setUp(() => new Promise<Response>(() => {}), 50);
    expect(await failure(call())).toMatchObject({ code: 'timeout', retryable: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses documents and a missing key before sending anything', async () => {
    const { llm, fetch } = setUp({});
    const input = { purpose: 'test', system: 's', prompt: 'p', schema };
    const documents = [{ mediaType: 'application/pdf', data: new Uint8Array([1]) }];
    expect(await failure(llm.generateObject({ ...input, documents }))).toMatchObject({
      code: 'rejected',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(() => new AnthropicLlm({ apiKey: '' })).toThrow(/ANTHROPIC_API_KEY/);
  });
});

it('works only where it is selected, and never starts in production', () => {
  registerAnthropicLlm();
  const real = { LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: KEY };
  expect(buildContainer(testEnv()).llm).not.toBeInstanceOf(AnthropicLlm);
  expect(buildContainer(testEnv(real)).llm).toBeInstanceOf(AnthropicLlm);
  expect(() => buildContainer({ ...testEnv(real), NODE_ENV: 'production' })).toThrow(
    'LLM_PROVIDER must select an adapter approved for production.',
  );
});
