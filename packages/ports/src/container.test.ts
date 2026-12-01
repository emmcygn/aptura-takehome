import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FakeIdentity } from './adapters/fake-identity.js';
import { FakeESign } from './adapters/fake-esign.js';
import { FakeEmbedding } from './adapters/fake-embedding.js';
import { FakeTranscription } from './adapters/fake-transcription.js';
import { FakeLlm } from './adapters/fake-llm.js';
import { buildContainer, registerAdapter } from './container.js';
import { MemoryFakeStateStore } from './adapters/fake-state.js';
import { MemoryDedupeStore } from './queue.js';
import { testEnv } from './test-env.js';

const productionAdapters = {
  NODE_ENV: 'production',
  LLM_PROVIDER: 'production-test',
  EMBEDDING_PROVIDER: 'production-test',
  TRANSCRIPTION_PROVIDER: 'production-test',
  IDENTITY_PROVIDER: 'production-test',
  ESIGN_PROVIDER: 'production-test',
} as const;

function unavailable(): Promise<never> {
  return Promise.reject(new Error('Test adapter called unexpectedly'));
}

registerAdapter('llm', 'production-test', () => ({ generateObject: unavailable }));
registerAdapter('embedding', 'production-test', () => ({ dimensions: 1024, embed: unavailable }));
registerAdapter('transcription', 'production-test', () => ({ transcribe: unavailable }));
registerAdapter('identity', 'production-test', () => ({
  createSession: unavailable,
  cleanup: unavailable,
  getResult: unavailable,
}));
registerAdapter('esign', 'production-test', () => ({
  createEnvelope: unavailable,
  cleanup: unavailable,
  getStatus: unavailable,
}));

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
    const env = testEnv(productionAdapters);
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
    const env = testEnv({ ...productionAdapters, [setting]: 'fake' });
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
  const env = testEnv({
    ...productionAdapters,
    IDENTITY_PROVIDER: 'fake-identity-alias',
    ESIGN_PROVIDER: 'fake-esign-alias',
  });
  expect(() => buildContainer(env, { dedupe: new MemoryDedupeStore() })).toThrow(
    /IDENTITY_PROVIDER.*fake.*production/,
  );
  expect(() =>
    buildContainer(
      { ...env, IDENTITY_PROVIDER: 'production-test' },
      {
        dedupe: new MemoryDedupeStore(),
      },
    ),
  ).toThrow(/ESIGN_PROVIDER.*fake.*production/);
});

it.each([
  ['llm', 'LLM_PROVIDER', () => new FakeLlm()],
  ['embedding', 'EMBEDDING_PROVIDER', () => new FakeEmbedding()],
  ['transcription', 'TRANSCRIPTION_PROVIDER', () => new FakeTranscription()],
] as const)(
  'rejects a production %s fake under its default name and an alias',
  (kind, setting, factory) => {
    registerAdapter(kind, 'production-alias', factory);
    // Keep the other settings registered so missing configuration cannot mask the alias.
    const env = testEnv(productionAdapters);
    for (const name of ['fake', 'production-alias']) {
      expect(() =>
        buildContainer(
          { ...env, [setting]: name },
          {
            dedupe: new MemoryDedupeStore(),
          },
        ),
      ).toThrow(new RegExp(setting + '.*fake.*production'));
    }
  },
);
