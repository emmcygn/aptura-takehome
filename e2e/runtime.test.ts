import { describe, expect, it, vi } from 'vitest';
import {
  Cleanup,
  appEnv,
  assertDatabaseUrl,
  assertQueueUrl,
  runSettings,
  serviceEnv,
} from './runtime.js';

const runId = 'c28105152f664e028f14c0974211cfbc';
const settings = () => runSettings(runId);
const database = 'postgres://aptura:aptura@localhost:5433/aptura_test_' + runId;
const queue = 'http://localhost:9324/000000000000/aptura-e2e-' + runId;

describe('resource ownership checks', () => {
  it('accepts a generated test database and refuses shared databases and other servers', () => {
    expect(() => assertDatabaseUrl(database)).not.toThrow();
    for (const url of [
      database.replace('aptura_test_' + runId, 'aptura'),
      database.replace('aptura_test_' + runId, 'aptura_dev'),
      database.replace('localhost', 'example.com'),
      database + '?host=example.com',
    ]) {
      expect(() => assertDatabaseUrl(url)).toThrow('Refusing to use a non-test database');
    }
  });

  it('accepts only this run’s exact queue at ElasticMQ', () => {
    expect(() => assertQueueUrl(queue, settings().resourceName)).not.toThrow();
    for (const url of [
      queue.replace(settings().resourceName, 'aptura-jobs'),
      queue.replace(runId, '00' + runId.slice(2)),
      queue.replace('localhost', 'example.com'),
      queue + '?QueueName=aptura-jobs',
    ]) {
      expect(() => assertQueueUrl(url, settings().resourceName)).toThrow(
        'Refusing to use a queue outside this run',
      );
    }
  });

  it('refuses malformed resource suffixes before constructing settings', () => {
    expect(() => runSettings('../aptura')).toThrow('Invalid browser test run identifier');
  });
});

describe('child environments', () => {
  it('passes only synthetic settings and resolves every provider to a fake', () => {
    const env = serviceEnv(settings(), database, queue);
    expect(env).toMatchObject({
      NODE_ENV: 'test',
      DATABASE_URL: database,
      SQS_QUEUE_URL: queue,
      S3_BUCKET: settings().resourceName,
      SMTP_URL: 'smtp://localhost:1025',
      LLM_PROVIDER: 'fake',
      EMBEDDING_PROVIDER: 'fake',
      IDENTITY_PROVIDER: 'fake',
      ESIGN_PROVIDER: 'fake',
      TRANSCRIPTION_PROVIDER: 'fake',
      OUTREACH_SEQUENCES: 'on',
    });
    expect(Object.keys(env).filter((key) => /^(AWS_|ANTHROPIC_|CI$|PATH$)/.test(key))).toEqual([]);
    expect(env.EMAIL_FROM).toContain(runId);
    expect(appEnv).toEqual({ NODE_ENV: 'production' });
  });

  it('refuses unsafe endpoints before exporting a child environment', () => {
    expect(() => serviceEnv(settings(), database, queue.replace('9324', '443'))).toThrow(
      'Refusing to use a queue outside this run',
    );
  });
});

describe('cleanup', () => {
  it('stops consumers before deleting resources and runs exactly once across callers', async () => {
    const done: string[] = [];
    const cleanup = new Cleanup();
    for (const name of ['database', 'queue', 'worker']) {
      cleanup.add(name, async () => {
        done.push(name);
      });
    }
    await Promise.all([cleanup.run(), cleanup.run()]);
    expect(done).toEqual(['worker', 'queue', 'database']);
  });

  it('continues after a failure and reports only the registered step name', async () => {
    const removed = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const cleanup = new Cleanup();
    cleanup.add('database', removed);
    cleanup.add('queue', async () => {
      throw new Error('private request details');
    });
    await expect(cleanup.run()).rejects.toThrow('Cleanup failed for queue');
    expect(removed).toHaveBeenCalledOnce();
  });
});
