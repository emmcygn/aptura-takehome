import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { z } from 'zod';
import { registerAdapter } from '../container.js';
import { LlmError } from '../llm-error.js';
import type { LlmPort } from '../llm.js';

export const ANTHROPIC_MODEL = 'claude-opus-5-5';
/** Includes thinking, which this model can't turn off. */
export const ANTHROPIC_MAX_OUTPUT_TOKENS = 6_000;
/** For the whole call. A worker job has 60 seconds for everything it does. */
export const ANTHROPIC_TIMEOUT_MS = 40_000;

export interface LlmUsage {
  inputTokens: number;
  /** Includes thinking. */
  outputTokens: number;
}

export interface AnthropicLlmOptions {
  apiKey: string | undefined;
  /** Defaults to `ANTHROPIC_MODEL`. The CV reader's `claude` mode picks a cheaper one. */
  model?: string;
  /** Includes thinking. Defaults to `ANTHROPIC_MAX_OUTPUT_TOKENS`. */
  maxOutputTokens?: number;
  timeoutMs?: number;
  /** Token counts only. Called for every reply that has them, even a refusal. */
  onUsage?: (usage: LlmUsage) => void;
  /** Tests pass a fake one. */
  fetch?: typeof globalThis.fetch;
}

/**
 * One structured request to Claude, with no tools, citations or streaming.
 *
 * It uses `create`, not the SDK's `parse`. `parse` reads the output before we
 * can check `stop_reason`, and its errors repeat the output.
 *
 * It makes one attempt. Callers decide whether to retry, so retries can be
 * counted and limited. Server-side refusal fallbacks are off: the docs don't
 * say they work with `output_config.format`, and they'd send the same text to
 * a second model and could bill for both.
 */
export class AnthropicLlm implements LlmPort {
  private readonly client: Anthropic;
  private readonly timeoutMs: number;
  private readonly model: string;
  private readonly maxOutputTokens: number;
  private readonly onUsage: ((usage: LlmUsage) => void) | undefined;

  constructor({ apiKey, model, maxOutputTokens, timeoutMs, onUsage, fetch }: AnthropicLlmOptions) {
    if (apiKey === undefined || apiKey === '') throw new Error('ANTHROPIC_API_KEY is required');
    this.timeoutMs = timeoutMs ?? ANTHROPIC_TIMEOUT_MS;
    this.model = model ?? ANTHROPIC_MODEL;
    this.maxOutputTokens = maxOutputTokens ?? ANTHROPIC_MAX_OUTPUT_TOKENS;
    this.onUsage = onUsage;
    // Set everything here that an environment variable could change. Otherwise
    // one could send a CV somewhere else, or put it in a log or a trace. With
    // an explicit key, the SDK doesn't look for a saved login.
    this.client = new Anthropic({
      apiKey,
      baseURL: 'https://api.anthropic.com',
      logLevel: 'off',
      openTelemetry: false,
      maxRetries: 0,
      timeout: this.timeoutMs,
      ...(fetch === undefined ? {} : { fetch }),
    });
  }

  async generateObject<T>(a: {
    purpose: string;
    system: string;
    prompt: string;
    schema: z.ZodType<T>;
    documents?: { mediaType: string; data: Uint8Array }[];
  }): Promise<T> {
    if (a.documents !== undefined && a.documents.length > 0) throw new LlmError('rejected');
    const { type, schema } = zodOutputFormat(a.schema);
    // The SDK's own timeout may not cover reading the body, so this does. Don't
    // rely on the request noticing the signal either: stop waiting regardless.
    const signal = AbortSignal.timeout(this.timeoutMs);
    let message: Anthropic.Message;
    try {
      const request = this.client.messages.create(
        {
          model: this.model,
          max_tokens: this.maxOutputTokens,
          system: a.system,
          messages: [{ role: 'user', content: a.prompt }],
          thinking: { type: 'adaptive' },
          output_config: { effort: 'low', format: { type, schema } },
        },
        { signal },
      );
      message = await Promise.race([request, whenAborted(signal)]);
    } catch (error) {
      throw signal.aborted ? new LlmError('timeout') : toLlmError(error);
    }
    this.onUsage?.({
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
    });

    switch (message.stop_reason) {
      case 'end_turn':
        break;
      case 'refusal':
        throw new LlmError('refused');
      case 'max_tokens':
      case 'model_context_window_exceeded':
        throw new LlmError('truncated');
      default:
        throw new LlmError('bad_output');
    }
    const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : []));
    let output: unknown;
    try {
      output = JSON.parse(text.join(''));
    } catch {
      throw new LlmError('bad_output');
    }
    const parsed = a.schema.safeParse(output);
    if (!parsed.success) throw new LlmError('bad_output');
    return parsed.data;
  }
}

function whenAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new LlmError('timeout')), { once: true });
  });
}

/** Keeps only a fixed code. Check the subclasses first. */
function toLlmError(error: unknown): LlmError {
  if (error instanceof Anthropic.APIConnectionTimeoutError) return new LlmError('timeout');
  if (error instanceof Anthropic.APIConnectionError) return new LlmError('network');
  if (error instanceof Anthropic.RateLimitError) return new LlmError('rate_limited');
  if (error instanceof Anthropic.APIError && typeof error.status === 'number') {
    if (error.status === 408) return new LlmError('timeout');
    if (error.status >= 500) return new LlmError('unavailable');
    return new LlmError('rejected');
  }
  // For example, the connection dropped while the body was being read.
  return new LlmError('network');
}

/**
 * Makes `LLM_PROVIDER=anthropic` work. Each process calls this once when it
 * starts. It isn't approved for production, so a production process that
 * selects it won't start. Approve it only after the security and data review.
 */
export function registerAnthropicLlm(): void {
  registerAdapter('llm', 'anthropic', ({ env }) => {
    return new AnthropicLlm({ apiKey: env.ANTHROPIC_API_KEY });
  });
}
