import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const exampleUrl = new URL('../../../.env.example', import.meta.url);
const example = parseEnv(readFileSync(exampleUrl, 'utf8'));

describe('loadEnv', () => {
  it('accepts the values in .env.example', () => {
    const env = loadEnv(example);

    expect(env.NODE_ENV).toBe('development');
    expect(env.DATABASE_URL).toBe('postgres://aptura:aptura@localhost:5433/aptura');
    expect(env.LLM_PROVIDER).toBe('fake');
    expect(env.S3_BUCKET).toBe('aptura-local');
    expect(env.SEED_PASSWORD).toBeTruthy();
  });

  it('treats empty optional values as unset', () => {
    const env = loadEnv({ ...example, ANTHROPIC_API_KEY: '', S3_ENDPOINT: '' });

    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.S3_ENDPOINT).toBeUndefined();
  });

  it('throws naming DATABASE_URL when it is missing', () => {
    const withoutDatabaseUrl = { ...example, DATABASE_URL: undefined };

    expect(() => loadEnv(withoutDatabaseUrl)).toThrow(/DATABASE_URL/);
  });

  it('throws naming ANTHROPIC_API_KEY when LLM_PROVIDER=anthropic has no key', () => {
    expect(() => loadEnv({ ...example, LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: '' })).toThrow(
      /ANTHROPIC_API_KEY/,
    );
  });

  it('accepts LLM_PROVIDER=anthropic when the key is present', () => {
    const env = loadEnv({ ...example, LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-test' });

    expect(env.LLM_PROVIDER).toBe('anthropic');
    expect(env.ANTHROPIC_API_KEY).toBe('sk-test');
  });

  it('rejects an unknown LLM_PROVIDER', () => {
    expect(() => loadEnv({ ...example, LLM_PROVIDER: 'openai' })).toThrow(/LLM_PROVIDER/);
  });
});
