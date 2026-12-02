import { timingSafeEqual } from 'node:crypto';
import { BlobNotFoundError, type BlobStore } from '../blob.js';

/**
 * Where the real sandbox adapters keep small JSON records (operation → provider
 * ID, and the last webhook answer), so every API task and the worker see the
 * same thing. Status, check type and timestamps only: never documents, images
 * or personal details.
 */
export const PROVIDER_STATE_PREFIX = 'provider-state/';

const MAX_RECORD_BYTES = 16 * 1024;

export class ProviderStateStore {
  constructor(
    private readonly blob: BlobStore,
    private readonly provider: 'docusign' | 'stripe-identity',
  ) {}

  private key(kind: string, id: string): string {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new Error('Invalid provider state ID');
    return `${PROVIDER_STATE_PREFIX}${this.provider}/${kind}/${id}.json`;
  }

  async read<T>(kind: string, id: string): Promise<T | undefined> {
    try {
      const bytes = await this.blob.get(this.key(kind, id), { maxBytes: MAX_RECORD_BYTES });
      return JSON.parse(Buffer.from(bytes).toString('utf8')) as T;
    } catch (error) {
      if (error instanceof BlobNotFoundError) return undefined;
      throw error;
    }
  }

  async write(kind: string, id: string, value: unknown): Promise<void> {
    const body = Buffer.from(JSON.stringify(value), 'utf8');
    await this.blob.put(this.key(kind, id), body, 'application/json');
  }

  async remove(kind: string, id: string): Promise<void> {
    await this.blob.delete(this.key(kind, id));
  }
}

/** Constant-time comparison of two signatures in the same encoding. */
export function sameSignature(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Why a webhook was refused. Fixed values, safe to log. */
export type WebhookRefusal = 'unconfigured' | 'bad_signature' | 'stale' | 'bad_body';

export type WebhookResult =
  { ok: true; duplicate: boolean } | { ok: false; reason: WebhookRefusal };

/** Webhook headers, lower-cased by the HTTP server. */
export type WebhookHeaders = Record<string, string | string[] | undefined>;

export function headerValue(headers: WebhookHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

/** Ports that take a provider's signed webhook. */
export interface WebhookReceiver {
  receiveWebhook(rawBody: Buffer, headers: WebhookHeaders): Promise<WebhookResult>;
}

export function isWebhookReceiver(value: unknown): value is WebhookReceiver {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { receiveWebhook?: unknown }).receiveWebhook === 'function'
  );
}
