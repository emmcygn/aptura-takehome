import { z } from 'zod';
import { MemoryBlobStore } from './adapters/memory-blob.js';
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

registerAdapter('llm', 'production-test', () => ({ generateObject: unavailable }), {
  productionApproved: true,
});
registerAdapter('embedding', 'production-test', () => ({ dimensions: 1024, embed: unavailable }), {
  productionApproved: true,
});
registerAdapter('transcription', 'production-test', () => ({ transcribe: unavailable }), {
  productionApproved: true,
});
registerAdapter(
  'identity',
  'production-test',
  () => ({
    createSession: unavailable,
    cleanup: unavailable,
    getResult: unavailable,
  }),
  { productionApproved: true },
);
registerAdapter(
  'esign',
  'production-test',
  () => ({
    createEnvelope: unavailable,
    cleanup: unavailable,
    getStatus: unavailable,
  }),
  { productionApproved: true },
);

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
    const embedding = new FakeEmbedding({ NODE_ENV: 'test' });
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
    expect(() => registerAdapter('llm', 'fake', () => new FakeLlm({ NODE_ENV: 'test' }))).toThrow(
      /already registered/,
    );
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
    ({ env }) => new FakeIdentity({ env, expertAppUrl: env.EXPERT_APP_URL }),
    { productionApproved: true },
  );
  registerAdapter(
    'esign',
    'fake-esign-alias',
    ({ env, blob }) => new FakeESign({ env, expertAppUrl: env.EXPERT_APP_URL, blob }),
    { productionApproved: true },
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
  ['llm', 'LLM_PROVIDER', () => new FakeLlm({ NODE_ENV: 'test' })],
  ['embedding', 'EMBEDDING_PROVIDER', () => new FakeEmbedding({ NODE_ENV: 'test' })],
  ['transcription', 'TRANSCRIPTION_PROVIDER', () => new FakeTranscription({ NODE_ENV: 'test' })],
] as const)(
  'rejects a production %s fake under its default name and an alias',
  (kind, setting, factory) => {
    registerAdapter(kind, 'production-alias', factory, { productionApproved: true });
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

it('rejects wrappers around all five fakes at production startup', () => {
  const local = buildContainer(testEnv());
  registerAdapter('llm', 'wrapped-fake', () => ({
    generateObject: local.llm.generateObject.bind(local.llm),
  }));
  registerAdapter('embedding', 'wrapped-fake', () => ({
    dimensions: 1024,
    embed: local.embedding.embed.bind(local.embedding),
  }));
  registerAdapter('transcription', 'wrapped-fake', () => ({
    transcribe: local.transcription.transcribe.bind(local.transcription),
  }));
  registerAdapter('identity', 'wrapped-fake', () => ({
    createSession: local.identity.createSession.bind(local.identity),
    getResult: local.identity.getResult.bind(local.identity),
    cleanup: local.identity.cleanup.bind(local.identity),
  }));
  registerAdapter('esign', 'wrapped-fake', () => ({
    createEnvelope: local.esign.createEnvelope.bind(local.esign),
    getStatus: local.esign.getStatus.bind(local.esign),
    cleanup: local.esign.cleanup.bind(local.esign),
  }));
  for (const setting of [
    'LLM_PROVIDER',
    'EMBEDDING_PROVIDER',
    'TRANSCRIPTION_PROVIDER',
    'IDENTITY_PROVIDER',
    'ESIGN_PROVIDER',
  ] as const) {
    expect(() =>
      buildContainer(testEnv({ ...productionAdapters, [setting]: 'wrapped-fake' })),
    ).toThrow(new RegExp(setting));
  }
});

it('rejects direct construction of every fake with the checked production environment', () => {
  const env = testEnv(productionAdapters);
  const expertAppUrl = env.EXPERT_APP_URL;
  const blob = new MemoryBlobStore();
  for (const construct of [
    () => new FakeLlm(env),
    () => new FakeEmbedding(env),
    () => new FakeTranscription(env),
    () => new FakeIdentity({ env, expertAppUrl }),
    () => new FakeESign({ env, expertAppUrl, blob }),
  ]) {
    expect(construct).toThrow('Fake providers are disabled in production');
  }
});

it('blocks every fake even when an approved adapter delegates to one built earlier', async () => {
  const local = buildContainer(testEnv());
  const approval = { productionApproved: true } as const;
  registerAdapter(
    'llm',
    'approved-wrapper-test',
    () => ({
      generateObject: (input) => local.llm.generateObject(input),
    }),
    approval,
  );
  registerAdapter(
    'embedding',
    'approved-wrapper-test',
    () => ({
      dimensions: 1024,
      async embed(input) {
        await Promise.resolve();
        return local.embedding.embed(input);
      },
    }),
    approval,
  );
  registerAdapter(
    'transcription',
    'approved-wrapper-test',
    () => ({
      transcribe: (key) => local.transcription.transcribe(key),
    }),
    approval,
  );
  registerAdapter(
    'identity',
    'approved-wrapper-test',
    () => ({
      createSession: (input) => local.identity.createSession(input),
      cleanup: (id) => local.identity.cleanup(id),
      getResult: (ref) => local.identity.getResult(ref),
    }),
    approval,
  );
  registerAdapter(
    'esign',
    'approved-wrapper-test',
    () => ({
      createEnvelope: (input) => local.esign.createEnvelope(input),
      cleanup: (id, options) => local.esign.cleanup(id, options),
      getStatus: (ref) => local.esign.getStatus(ref),
    }),
    approval,
  );
  const name = 'approved-wrapper-test';
  const ports = buildContainer(
    testEnv({
      ...productionAdapters,
      LLM_PROVIDER: name,
      EMBEDDING_PROVIDER: name,
      TRANSCRIPTION_PROVIDER: name,
      IDENTITY_PROVIDER: name,
      ESIGN_PROVIDER: name,
    }),
    { dedupe: new MemoryDedupeStore() },
  );
  for (const invoke of [
    async () =>
      ports.llm.generateObject({ purpose: 'unit', system: '', prompt: '', schema: z.string() }),
    async () => ports.embedding.embed(['unit']),
    async () => ports.transcription.transcribe('unit'),
    async () => ports.identity.getResult('unit'),
    async () => ports.esign.getStatus('unit'),
  ]) {
    await expect(invoke()).rejects.toThrow('Fake providers are disabled in production');
  }
});
