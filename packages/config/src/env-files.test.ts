import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveEnvSource } from './env-files.js';
import { loadEnv } from './env.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aptura-config-'));
});

afterEach(() => {
  rmSync(root, { recursive: true });
});

const write = (name: string, body: string) => writeFileSync(join(root, name), body);

describe('resolveEnvSource', () => {
  it('uses .env.example on a fresh clone', () => {
    write('.env.example', 'NODE_ENV=development\nS3_BUCKET=from-example\n');

    expect(resolveEnvSource({}, root)).toMatchObject({
      NODE_ENV: 'development',
      S3_BUCKET: 'from-example',
    });
  });

  it('uses .env instead of .env.example, never a mix of both', () => {
    write('.env.example', 'NODE_ENV=development\nS3_BUCKET=from-example\nS3_REGION=example\n');
    write('.env', 'NODE_ENV=development\nS3_BUCKET=from-env\n');

    const source = resolveEnvSource({}, root);

    expect(source.S3_BUCKET).toBe('from-env');
    expect(source.S3_REGION).toBeUndefined();
  });

  it('never overrides a variable that is already set, even to an empty string', () => {
    write('.env', 'NODE_ENV=development\nS3_BUCKET=from-file\nANTHROPIC_API_KEY=from-file\n');

    const source = resolveEnvSource({ S3_BUCKET: 'from-shell', ANTHROPIC_API_KEY: '' }, root);

    expect(source.S3_BUCKET).toBe('from-shell');
    expect(source.ANTHROPIC_API_KEY).toBe('');
  });

  it.each(['production', 'test'])('loads no file when NODE_ENV=%s', (nodeEnv) => {
    write('.env', 'S3_BUCKET=from-env\n');
    write('.env.example', 'S3_BUCKET=from-example\n');

    expect(resolveEnvSource({ NODE_ENV: nodeEnv }, root)).toEqual({ NODE_ENV: nodeEnv });
  });

  it('refuses a file that tries to turn production on', () => {
    write('.env', 'NODE_ENV=production\n');

    expect(() => resolveEnvSource({}, root)).toThrow(/NODE_ENV=production.*real environment/);
  });

  it('reports an unreadable development config without exposing its filesystem path', () => {
    mkdirSync(join(root, '.env'));
    expect(() => resolveEnvSource({}, root)).toThrow(
      /^Could not read the development environment file\.$/,
    );
  });

  it('does not change the environment it is given', () => {
    write('.env', 'NODE_ENV=development\nS3_BUCKET=from-env\n');
    const environment = {};

    resolveEnvSource(environment, root);

    expect(environment).toEqual({});
  });

  it('leaves NODE_ENV unset when there are no files, and loadEnv then names it', () => {
    const source = resolveEnvSource({}, root);

    expect(source.NODE_ENV).toBeUndefined();
    expect(() => loadEnv(source)).toThrow(/NODE_ENV/);
  });
});

it('preserves an explicitly empty NODE_ENV so validation rejects it', () => {
  write('.env', 'NODE_ENV=development\nS3_BUCKET=from-file\n');
  const source = resolveEnvSource({ NODE_ENV: '' }, root);
  expect(source).toEqual({ NODE_ENV: '' });
  expect(() => loadEnv(source)).toThrow(/NODE_ENV/);
});
