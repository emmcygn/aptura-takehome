import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FakeIdentity } from './adapters/fake-identity.js';
import { FakeESign } from './adapters/fake-esign.js';
import { FakeEmbedding } from './adapters/fake-embedding.js';
import { FakeLlm } from './adapters/fake-llm.js';
import { buildContainer, registerAdapter } from './container.js';
import { MemoryFakeStateStore } from './adapters/fake-state.js';
import { MemoryDedupeStore } from './queue.js';
import { testEnv } from './test-env.js';

describe('buildContainer', () => {
  it('wires every port with fakes for the provider-selected ones', async () => {
    const ports = buildContainer(testEnv());
    expect(Object.keys(ports).sort()).toEqual(
      [
        'blob',
        'dedupe',
        'email',
        'embedding',
        'esign',
        'identity',
        'llm',
        'queue',
        'transcription',
      ].sort(),
    );
    expect(ports.embedding.dimensions).toBe(1024);
    const session = await ports.identity.createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply',
    });
    expect(session.url.startsWith('http://localhost:5173/fake/identity/')).toBe(true);
  });

  it('uses a caller-supplied dedupe store', () => {
    const dedupe = new MemoryDedupeStore();
    expect(buildContainer(testEnv(), { dedupe }).dedupe).toBe(dedupe);
  });

  it('fails at startup naming the env var when a provider has no adapter', () => {
    expect(() => buildContainer(testEnv({ IDENTITY_PROVIDER: 'persona' }))).toThrow(
      /IDENTITY_PROVIDER must select a registered adapter/,
    );
    expect(() => buildContainer(testEnv({ ESIGN_PROVIDER: 'docusign' }))).toThrow(/ESIGN_PROVIDER/);
    expect(() => buildContainer(testEnv({ TRANSCRIPTION_PROVIDER: 'whisper' }))).toThrow(
      /TRANSCRIPTION_PROVIDER/,
    );
    expect(() => buildContainer(testEnv({ EMBEDDING_PROVIDER: 'voyage' }))).toThrow(
      /EMBEDDING_PROVIDER/,
    );
    expect(() =>
      buildContainer(testEnv({ LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-test' })),
    ).toThrow(/LLM_PROVIDER must select a registered adapter/);
  });

  it('lets a registered adapter be selected by env', () => {
    const embedding = new FakeEmbedding();
    registerAdapter('embedding', 'registry-test', () => embedding);
    expect(buildContainer(testEnv({ EMBEDDING_PROVIDER: 'registry-test' })).embedding).toBe(
      embedding,
    );
  });

  it('shares fake identity and e-sign state across containers via fakeState', async () => {
    const fakeState = new MemoryFakeStateStore();
    const a = buildContainer(testEnv(), { fakeState });
    const b = buildContainer(testEnv(), { fakeState });

    const session = await a.identity.createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply',
    });
    expect(await b.identity.getResult(session.providerRef)).toEqual({ status: 'pending' });

    const envelope = await a.esign.createEnvelope({
      operationId: randomUUID(),
      contractId: 'c1',
      html: '<p>hi</p>',
      signer: { name: 'A', email: 'a@example.test' },
      returnUrl: 'http://localhost:5173/apply',
    });
    expect(await b.esign.getStatus(envelope.providerRef)).toEqual({ status: 'sent' });
  });

  it('keeps fake state private to a container when no store is passed', async () => {
    const a = buildContainer(testEnv());
    const b = buildContainer(testEnv());
    const session = await a.identity.createSession({
      operationId: randomUUID(),
      expertId: 'e1',
      returnUrl: 'http://localhost:5173/apply',
    });
    await expect(b.identity.getResult(session.providerRef)).rejects.toThrow(/unknown identity/);
  });

  it('warns in production when no dedupe store is passed', () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m), error: () => undefined };
    registerAdapter('identity', 'production-test', () => ({
      createSession: () => Promise.reject(new Error('unused')),
      cleanup: () => Promise.resolve(),
      getResult: () => Promise.resolve({ status: 'pending' }),
    }));
    registerAdapter('esign', 'production-test', () => ({
      createEnvelope: () => Promise.reject(new Error('unused')),
      cleanup: () => Promise.resolve(),
      getStatus: () => Promise.resolve({ status: 'sent' }),
    }));
    const env = testEnv({
      NODE_ENV: 'production',
      LLM_PROVIDER: 'fake',
      EMBEDDING_PROVIDER: 'fake',
      TRANSCRIPTION_PROVIDER: 'fake',
      IDENTITY_PROVIDER: 'production-test',
      ESIGN_PROVIDER: 'production-test',
    });
    buildContainer(env, { logger });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/DedupeStore/);
    buildContainer(env, {
      logger,
      dedupe: new MemoryDedupeStore(),
    });
    buildContainer(testEnv(), { logger });
    expect(warnings).toHaveLength(1);
  });

  it('refuses to register the same adapter twice', () => {
    expect(() => registerAdapter('llm', 'fake', () => new FakeLlm())).toThrow(/already registered/);
  });
});

it.each(['IDENTITY_PROVIDER', 'ESIGN_PROVIDER'] as const)(
  'refuses fake %s in production',
  (setting) => {
    const env = testEnv({
      NODE_ENV: 'production',
      LLM_PROVIDER: 'fake',
      EMBEDDING_PROVIDER: 'fake',
      TRANSCRIPTION_PROVIDER: 'fake',
      IDENTITY_PROVIDER: 'unregistered',
      ESIGN_PROVIDER: 'unregistered',
      [setting]: 'fake',
    });
    expect(() => buildContainer(env)).toThrow(new RegExp(setting + '.*fake.*production'));
  },
);

it('refuses fake identity and e-sign implementations even under another name in production', () => {
  registerAdapter(
    'identity',
    'fake-identity-alias',
    ({ env }) => new FakeIdentity({ expertAppUrl: env.EXPERT_APP_URL }),
  );
  registerAdapter(
    'esign',
    'fake-esign-alias',
    ({ env, blob }) => new FakeESign({ expertAppUrl: env.EXPERT_APP_URL, blob }),
  );
  registerAdapter('identity', 'real-identity-alias-test', () => ({
    createSession: () => Promise.reject(new Error('unused')),
    cleanup: () => Promise.resolve(),
    getResult: () => Promise.resolve({ status: 'pending' }),
  }));
  const env = testEnv({
    NODE_ENV: 'production',
    LLM_PROVIDER: 'fake',
    EMBEDDING_PROVIDER: 'fake',
    TRANSCRIPTION_PROVIDER: 'fake',
    IDENTITY_PROVIDER: 'fake-identity-alias',
    ESIGN_PROVIDER: 'fake-esign-alias',
  });
  expect(() => buildContainer(env, { dedupe: new MemoryDedupeStore() })).toThrow(
    /IDENTITY_PROVIDER.*fake.*production/,
  );
  expect(() =>
    buildContainer(
      { ...env, IDENTITY_PROVIDER: 'real-identity-alias-test' },
      {
        dedupe: new MemoryDedupeStore(),
      },
    ),
  ).toThrow(/ESIGN_PROVIDER.*fake.*production/);
});
