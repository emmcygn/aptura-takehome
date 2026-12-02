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

  it('leaves CV reading off unless it is turned on with the right provider', () => {
    expect(loadEnv({ ...example, CV_PARSING: undefined }).CV_PARSING).toBeUndefined();
    expect(loadEnv({ ...example, CV_PARSING: '' }).CV_PARSING).toBeUndefined();
    expect(loadEnv({ ...example, CV_PARSING: 'demo' }).CV_PARSING).toBe('demo');
    expect(() => loadEnv({ ...example, CV_PARSING: 'anthropic' })).toThrow(
      /CV_PARSING: can only be anthropic/,
    );
    const real = { LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-test' };
    expect(loadEnv({ ...example, ...real }).CV_PARSING).toBeUndefined();
    expect(loadEnv({ ...example, ...real, CV_PARSING: 'anthropic' }).CV_PARSING).toBe('anthropic');
    expect(() => loadEnv({ ...example, NODE_ENV: 'production', CV_PARSING: 'demo' })).toThrow(
      /CV_PARSING: cannot be demo in production/,
    );
    expect(() => loadEnv({ ...example, CV_PARSING: 'yes' })).toThrow(/CV_PARSING/);
  });

  it('accepts any LLM_PROVIDER name (adapters are registered at startup)', () => {
    expect(loadEnv({ ...example, LLM_PROVIDER: 'openai' }).LLM_PROVIDER).toBe('openai');
    expect(loadEnv({ ...example, LLM_PROVIDER: undefined }).LLM_PROVIDER).toBe('fake');
  });

  it('SQS_REGION is optional and empty counts as unset', () => {
    expect(loadEnv(example).SQS_REGION).toBeUndefined();
    expect(loadEnv({ ...example, SQS_REGION: '' }).SQS_REGION).toBeUndefined();
    expect(loadEnv({ ...example, SQS_REGION: 'eu-west-1' }).SQS_REGION).toBe('eu-west-1');
  });
});

it.each(['javascript:alert(1)', 'https://name:secret@experts.example.test'])(
  'rejects an unsafe expert app URL without echoing it',
  (value) => {
    expect(() => loadEnv({ ...example, EXPERT_APP_URL: value })).toThrow(/EXPERT_APP_URL/);
    expect(() => loadEnv({ ...example, EXPERT_APP_URL: value })).not.toThrow(value);
  },
);

it.each([
  'LLM_PROVIDER',
  'EMBEDDING_PROVIDER',
  'IDENTITY_PROVIDER',
  'ESIGN_PROVIDER',
  'TRANSCRIPTION_PROVIDER',
] as const)('requires an explicit %s in production', (setting) => {
  const production = {
    ...example,
    NODE_ENV: 'production',
    LLM_PROVIDER: 'registered',
    EMBEDDING_PROVIDER: 'registered',
    IDENTITY_PROVIDER: 'registered',
    ESIGN_PROVIDER: 'registered',
    TRANSCRIPTION_PROVIDER: 'registered',
    [setting]: undefined,
  };
  expect(() => loadEnv(production)).toThrow(new RegExp(setting));
});
