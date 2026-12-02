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

  it('sends through SMTP unless told otherwise, with no redirect', () => {
    const env = loadEnv(example);
    expect(env.EMAIL_TRANSPORT).toBe('smtp');
    expect(env.EMAIL_REDIRECT_TO).toBeUndefined();
  });

  it('keeps outreach sequences off unless set to on', () => {
    expect(loadEnv(example).OUTREACH_SEQUENCES).toBe('off');
    expect(loadEnv({ ...example, OUTREACH_SEQUENCES: '' }).OUTREACH_SEQUENCES).toBe('off');
    expect(loadEnv({ ...example, OUTREACH_SEQUENCES: 'on' }).OUTREACH_SEQUENCES).toBe('on');
    expect(() => loadEnv({ ...example, OUTREACH_SEQUENCES: 'yes' })).toThrow(/OUTREACH_SEQUENCES/);
  });

  it('takes a 32-byte INTAKE_KEY_ENCRYPTION_KEY with or without base64 padding', () => {
    const padded = Buffer.alloc(32, 9).toString('base64');
    const unpadded = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v';
    expect(
      loadEnv({ ...example, INTAKE_KEY_ENCRYPTION_KEY: padded }).INTAKE_KEY_ENCRYPTION_KEY,
    ).toBe(padded);
    expect(
      loadEnv({ ...example, INTAKE_KEY_ENCRYPTION_KEY: unpadded }).INTAKE_KEY_ENCRYPTION_KEY,
    ).toBe(unpadded);
    expect(Buffer.from(unpadded, 'base64')).toHaveLength(32);
    expect(() => loadEnv({ ...example, INTAKE_KEY_ENCRYPTION_KEY: 'short' })).toThrow(
      /INTAKE_KEY_ENCRYPTION_KEY/,
    );
  });

  it('refuses Resend without the redirect inbox, in every mode', () => {
    for (const NODE_ENV of ['development', 'test', 'production']) {
      const resend = { ...example, NODE_ENV, EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: 're_k' };
      expect(() => loadEnv(resend)).toThrow(/EMAIL_REDIRECT_TO: is required/);
      expect(() => loadEnv({ ...resend, EMAIL_REDIRECT_TO: '' })).toThrow(/EMAIL_REDIRECT_TO/);
    }
  });

  it('refuses Resend without a key, and never puts the key in the error', () => {
    const resend = {
      ...example,
      EMAIL_TRANSPORT: 'resend',
      EMAIL_REDIRECT_TO: 'not an address',
      RESEND_API_KEY: 're_secret_value',
    };
    expect(() => loadEnv(resend)).toThrow(/EMAIL_REDIRECT_TO/);
    expect(() => loadEnv(resend)).not.toThrow(/re_secret_value|not an address/);
    expect(() =>
      loadEnv({ ...resend, EMAIL_REDIRECT_TO: 'someone@example.com', RESEND_API_KEY: '' }),
    ).toThrow(/RESEND_API_KEY: is required/);
  });

  it('accepts Resend with a key and the redirect inbox', () => {
    const env = loadEnv({
      ...example,
      EMAIL_TRANSPORT: 'resend',
      RESEND_API_KEY: 're_k',
      EMAIL_REDIRECT_TO: 'someone@example.com',
    });
    expect(env.EMAIL_TRANSPORT).toBe('resend');
    expect(env.EMAIL_REDIRECT_TO).toBe('someone@example.com');
  });

  it('falls back safely while key secrets still hold the placeholder', () => {
    const placeholder = {
      ...example,
      CV_PARSING: 'claude',
      ANTHROPIC_API_KEY: 'REPLACE_ME',
      EMAIL_TRANSPORT: 'resend',
      RESEND_API_KEY: 'REPLACE_ME',
      EMAIL_REDIRECT_TO: 'someone@example.com',
      SMTP_URL: 'smtps://REPLACE_ME:REPLACE_ME@email-smtp.us-east-1.amazonaws.com:465',
    };
    const env = loadEnv(placeholder);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CV_PARSING).toBe('claude');
    expect(env.RESEND_API_KEY).toBeUndefined();
    expect(env.EMAIL_TRANSPORT).toBe('smtp');
    expect(env.EMAIL_REDIRECT_TO).toBe('someone@example.com');
    expect(env.SMTP_URL).toBe('smtps://mail.invalid:465');

    const real = loadEnv({ ...placeholder, ANTHROPIC_API_KEY: 'sk-x', RESEND_API_KEY: 're_k' });
    expect(real.ANTHROPIC_API_KEY).toBe('sk-x');
    expect(real.EMAIL_TRANSPORT).toBe('resend');
    // A key that is really missing still fails startup.
    expect(() => loadEnv({ ...placeholder, RESEND_API_KEY: '' })).toThrow(/RESEND_API_KEY/);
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

  it('allows the claude CV reader without a provider or key, but not in real production', () => {
    expect(loadEnv({ ...example, CV_PARSING: 'claude' }).CV_PARSING).toBe('claude');
    const keyed = loadEnv({ ...example, CV_PARSING: 'claude', ANTHROPIC_API_KEY: 'sk-test' });
    expect(keyed.LLM_PROVIDER).toBe('fake');
    expect(() => loadEnv({ ...example, NODE_ENV: 'production', CV_PARSING: 'claude' })).toThrow(
      /CV_PARSING: can only be claude in production on the short AWS demo/,
    );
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
