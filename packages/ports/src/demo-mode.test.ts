import { createHash } from 'node:crypto';
import { loadEnv, type Env } from '@aptura/config';
import { describe, expect, it } from 'vitest';
import { FakeEmbedding } from './adapters/fake-embedding.js';
import { inApprovedDemo } from './adapters/fake-environment.js';
import { FakeIdentity } from './adapters/fake-identity.js';
import { FakeLlm } from './adapters/fake-llm.js';
import { MemoryFakeStateStore } from './adapters/fake-state.js';
import { buildContainer, registerAdapter } from './container.js';

const expert = 'https://d1111111111111.cloudfront.net';
const ops = 'https://d2222222222222.cloudfront.net';
const bucket = 'demo-uploads-bucket';
const queue = 'https://sqs.us-east-1.amazonaws.com/000000000000/demo-jobs';
const base = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://user:pass@db.test/aptura',
  S3_REGION: 'us-east-1',
  S3_BUCKET: bucket,
  SQS_QUEUE_URL: queue,
  SMTP_URL: 'smtps://mail.invalid:465',
  EMAIL_FROM: 'demo@example.invalid',
  API_URL: `${expert}/api`,
  EXPERT_APP_URL: expert,
  OPS_APP_URL: ops,
  SESSION_SECRET: 'x'.repeat(64),
  SEED_PASSWORD: 'not-used',
  LLM_PROVIDER: 'fake',
  EMBEDDING_PROVIDER: 'fake',
  IDENTITY_PROVIDER: 'fake',
  ESIGN_PROVIDER: 'fake',
  TRANSCRIPTION_PROVIDER: 'fake',
};
const id = createHash('sha256').update(`${expert}\n${ops}\n${bucket}\n${queue}\n`).digest('hex');
const demo: Env = loadEnv({ ...base, DEMO_DEPLOYMENT_ID: id });
const production: Env = loadEnv(base);
const silent = { warn: () => {}, info: () => {}, error: () => {} } as never;

// A custom provider must never smuggle a fake in, even in the demo.
registerAdapter('embedding', 'demo-wrapped-fake', ({ env }) => new FakeEmbedding(env), {
  productionApproved: true,
});

describe('demo mode for the built-in fakes', () => {
  it('still refuses every fake in production without the demo ID', () => {
    expect(() => buildContainer(production, { logger: silent })).toThrow(/cannot be fake/);
    expect(() => new FakeEmbedding(production)).toThrow();
  });

  it('builds only the built-in fakes for the approved demo, and they work', async () => {
    const ports = buildContainer(demo, { logger: silent });
    expect(ports.identity).toBeInstanceOf(FakeIdentity);
    const [vector] = await ports.embedding.embed(['made-up text']);
    expect(vector).toHaveLength(1024);
  });

  it('refuses a custom provider in the demo, even one that wraps a fake', () => {
    const env = loadEnv({ ...base, DEMO_DEPLOYMENT_ID: id });
    expect(() =>
      buildContainer({ ...env, EMBEDDING_PROVIDER: 'demo-wrapped-fake' }, { logger: silent }),
    ).toThrow(/PROVIDER/);
  });

  it('refuses a fake made outside the container, unless it runs inside the checked demo', async () => {
    expect(() => new FakeLlm(demo)).toThrow();
    const options = { env: demo, expertAppUrl: expert, store: new MemoryFakeStateStore() };
    expect(() => new FakeIdentity(options)).toThrow();
    const made = inApprovedDemo(demo, () => new FakeIdentity(options));
    await expect(made.getSession('missing')).rejects.toThrow();
    await expect(inApprovedDemo(demo, () => made.getSession('missing'))).resolves.toBeUndefined();
  });

  it('refuses to enter the demo with any settings that are not approved', () => {
    expect(() => inApprovedDemo(production, () => 1)).toThrow();
    expect(() => inApprovedDemo({ ...demo, IDENTITY_PROVIDER: 'other' }, () => 1)).toThrow();
    expect(() => inApprovedDemo({ ...demo, NODE_ENV: 'development' }, () => 1)).toThrow();
  });
});
