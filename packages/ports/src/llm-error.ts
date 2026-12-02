export const LLM_ERROR_CODES = [
  'refused',
  'truncated',
  'bad_output',
  'rate_limited',
  'unavailable',
  'timeout',
  'network',
  /** The provider, or the adapter, won't accept this request or key. */
  'rejected',
] as const;
export type LlmErrorCode = (typeof LLM_ERROR_CODES)[number];

const RETRYABLE: ReadonlySet<LlmErrorCode> = new Set([
  'rate_limited',
  'unavailable',
  'timeout',
  'network',
]);

/**
 * All an LLM call can say about what went wrong. It has no cause or provider
 * message, because those can repeat the prompt or the model's output.
 */
export class LlmError extends Error {
  readonly retryable: boolean;

  constructor(readonly code: LlmErrorCode) {
    super(`LLM request failed: ${code}`);
    this.name = 'LlmError';
    this.retryable = RETRYABLE.has(code);
  }
}
