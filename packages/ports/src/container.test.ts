import { describe, expect, it } from 'vitest';
import { FakeEmbedding } from './adapters/fake-embedding.js';
import { FakeLlm } from './adapters/fake-llm.js';
import { buildContainer, registerAdapter } from './container.js';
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
    const session = await ports.identity.createSession({ expertId: 'e1', returnUrl: 'http://x' });
    expect(session.url.startsWith('http://localhost:5173/fake/identity/')).toBe(true);
  });

  it('uses a caller-supplied dedupe store', () => {
    const dedupe = new MemoryDedupeStore();
    expect(buildContainer(testEnv(), { dedupe }).dedupe).toBe(dedupe);
  });

  it('fails at startup naming the env var when a provider has no adapter', () => {
    expect(() => buildContainer(testEnv({ IDENTITY_PROVIDER: 'persona' }))).toThrow(
      /IDENTITY_PROVIDER="persona"/,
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
    ).toThrow(/LLM_PROVIDER="anthropic"/);
  });

  it('lets a registered adapter be selected by env', () => {
    const embedding = new FakeEmbedding();
    registerAdapter('embedding', 'registry-test', () => embedding);
    expect(buildContainer(testEnv({ EMBEDDING_PROVIDER: 'registry-test' })).embedding).toBe(
      embedding,
    );
  });

  it('refuses to register the same adapter twice', () => {
    expect(() => registerAdapter('llm', 'fake', () => new FakeLlm())).toThrow(/already registered/);
  });
});
