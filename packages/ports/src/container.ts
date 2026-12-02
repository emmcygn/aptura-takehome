import {
  FakeInProductionError,
  inApprovedDemo,
  inProductionProvider,
} from './adapters/fake-environment.js';
import type { Env } from '@aptura/config';
// The demo check only, so worker bundles don't load the env-file reader.
import { isApprovedDemo } from '@aptura/config/demo';
import { FakeESign } from './adapters/fake-esign.js';
import { FakeEmbedding } from './adapters/fake-embedding.js';
import { FakeIdentity } from './adapters/fake-identity.js';
import { FakeLlm } from './adapters/fake-llm.js';
import { MemoryFakeStateStore, type FakeStateStore } from './adapters/fake-state.js';
import { FakeTranscription } from './adapters/fake-transcription.js';
import { S3BlobStore } from './adapters/s3-blob.js';
import { createEmailPort } from './adapters/redirect-email.js';
import { SqsQueue } from './adapters/sqs-queue.js';
import type { BlobStore } from './blob.js';
import type { EmailPort } from './email.js';
import type { EmbeddingPort } from './embedding.js';
import type { ESignPort } from './esign.js';
import type { IdentityPort } from './identity.js';
import type { LlmPort } from './llm.js';
import { consoleLogger, type Logger } from './logger.js';
import { MemoryDedupeStore, type DedupeStore, type Queue } from './queue.js';
import type { TranscriptionPort } from './transcription.js';

export interface Ports {
  blob: BlobStore;
  queue: Queue;
  llm: LlmPort;
  embedding: EmbeddingPort;
  identity: IdentityPort;
  esign: ESignPort;
  transcription: TranscriptionPort;
  email: EmailPort;
  dedupe: DedupeStore;
}

/** Ports that are chosen by a `*_PROVIDER` env var. */
export interface AdapterKinds {
  llm: LlmPort;
  embedding: EmbeddingPort;
  identity: IdentityPort;
  esign: ESignPort;
  transcription: TranscriptionPort;
}

export type AdapterKind = keyof AdapterKinds;

/** What a factory may build from. `blob` is there for adapters that store files. */
export interface AdapterContext {
  env: Env;
  blob: BlobStore;
  /** Shared by the fake identity and e-sign adapters. */
  fakeState: FakeStateStore;
}

export type AdapterFactory<K extends AdapterKind> = (ctx: AdapterContext) => AdapterKinds[K];

const PROVIDER_VARS = {
  llm: 'LLM_PROVIDER',
  embedding: 'EMBEDDING_PROVIDER',
  identity: 'IDENTITY_PROVIDER',
  esign: 'ESIGN_PROVIDER',
  transcription: 'TRANSCRIPTION_PROVIDER',
} as const satisfies Record<AdapterKind, keyof Env>;

const FAKE_IMPLEMENTATIONS = {
  llm: FakeLlm,
  embedding: FakeEmbedding,
  identity: FakeIdentity,
  esign: FakeESign,
  transcription: FakeTranscription,
};

const providerKinds = Object.keys(PROVIDER_VARS) as AdapterKind[];
const registry = new Map<
  string,
  { factory: AdapterFactory<AdapterKind>; productionApproved: boolean; demoSandbox: boolean }
>();

function registryKey(kind: AdapterKind, name: string): string {
  return `${kind}:${name}`;
}

/**
 * Makes `name` a valid value for the kind's `*_PROVIDER` env var. Feature
 * teams call this at startup to plug in a real provider.
 */
export function registerAdapter<K extends AdapterKind>(
  kind: K,
  name: string,
  factory: AdapterFactory<K>,
  options?: { productionApproved?: true; demoSandbox?: true },
): void {
  const key = registryKey(kind, name);
  if (registry.has(key)) throw new Error(`adapter already registered: ${kind} "${name}"`);
  registry.set(key, {
    factory,
    productionApproved: options?.productionApproved === true,
    // Only the names the demo check allows (SANDBOX_PROVIDERS in @aptura/config).
    demoSandbox: options?.demoSandbox === true && DEMO_SANDBOX_NAMES[kind] === name,
  });
}

/** The sandbox adapters the AWS demo may use besides the built-in fakes. */
const DEMO_SANDBOX_NAMES: Partial<Record<AdapterKind, string>> = {
  esign: 'docusign',
  identity: 'stripe_identity',
};

/** The only factories the AWS demo may use. A custom name can't stand in for them. */
const BUILT_IN_FAKES: { [K in AdapterKind]: AdapterFactory<K> } = {
  llm: ({ env }) => new FakeLlm(env),
  embedding: ({ env }) => new FakeEmbedding(env),
  identity: ({ env, fakeState }) =>
    new FakeIdentity({ env, expertAppUrl: env.EXPERT_APP_URL, store: fakeState }),
  esign: ({ env, blob, fakeState }) =>
    new FakeESign({ env, expertAppUrl: env.EXPERT_APP_URL, blob, store: fakeState }),
  transcription: ({ env }) => new FakeTranscription(env),
};
for (const kind of providerKinds) registerAdapter(kind, 'fake', BUILT_IN_FAKES[kind]);

type ProviderSetting = (typeof PROVIDER_VARS)[AdapterKind];

class ProviderConfigurationError extends Error {
  constructor(
    readonly setting: ProviderSetting,
    readonly problem: 'fake' | 'unregistered' | 'initialization' | 'approval' | 'demo',
  ) {
    super(
      problem === 'fake'
        ? `${setting} cannot be fake in production.`
        : problem === 'unregistered'
          ? `${setting} must select a registered adapter.`
          : problem === 'approval'
            ? `${setting} must select an adapter approved for production.`
            : problem === 'demo'
              ? `${setting} must be the built-in fake in the demo.`
              : `The adapter selected by ${setting} could not start.`,
    );
    this.name = setting;
  }
}

function resolveAdapter<K extends AdapterKind>(kind: K, ctx: AdapterContext): AdapterKinds[K] {
  const variable = PROVIDER_VARS[kind];
  const entry = registry.get(registryKey(kind, ctx.env[variable] ?? ''));
  if (entry === undefined) throw new ProviderConfigurationError(variable, 'unregistered');
  const production = ctx.env.NODE_ENV === 'production';
  const demo = production && isApprovedDemo(ctx.env);
  const run = demo ? <T>(work: () => T): T => inApprovedDemo(ctx.env, work) : inProductionProvider;
  let adapter: AdapterKinds[AdapterKind];
  try {
    adapter = production ? run(() => entry.factory(ctx)) : entry.factory(ctx);
  } catch (error) {
    throw new ProviderConfigurationError(
      variable,
      error instanceof FakeInProductionError ? 'fake' : 'initialization',
    );
  }
  if (
    demo &&
    !entry.demoSandbox &&
    Object.getPrototypeOf(adapter) !== FAKE_IMPLEMENTATIONS[kind].prototype
  ) {
    throw new ProviderConfigurationError(variable, 'demo');
  }
  if (production && !demo && adapter instanceof FAKE_IMPLEMENTATIONS[kind]) {
    throw new ProviderConfigurationError(variable, 'fake');
  }
  if (!production) return adapter as AdapterKinds[K];
  // A production adapter can delegate to an object created before startup.
  // Propagate the checked environment through its synchronous and async calls.
  const facade = Object.create(Object.getPrototypeOf(adapter)) as AdapterKinds[K];
  return new Proxy(facade, {
    get(_target, property: string | symbol) {
      const value: unknown = run(() => Reflect.get(adapter, property, adapter));
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => run(() => Reflect.apply(value, adapter, args));
    },
  }) as AdapterKinds[K];
}

export interface ContainerOptions {
  /** Cross-process dedupe for `Queue.enqueue`. Defaults to in-process only. */
  dedupe?: DedupeStore;
  /**
   * Where fake identity and e-sign sessions live. Pass a database-backed store
   * so every API instance and the worker see the same sessions; the default is
   * private to this container.
   */
  fakeState?: FakeStateStore;
  logger?: Logger;
}

/** Wires every port from env: real S3/SQS, SMTP or Resend email, and the provider-selected adapters. */
export function buildContainer(env: Env, opts: ContainerOptions = {}): Ports {
  if (env.NODE_ENV === 'production') {
    // Report invalid provider configuration before initializing any factory.
    const demo = isApprovedDemo(env);
    for (const kind of providerKinds) {
      const setting = PROVIDER_VARS[kind];
      if (demo) {
        // The demo allows only the built-in fakes, and nothing that stands in for them.
        const entry = registry.get(registryKey(kind, env[setting]));
        if (entry?.factory !== BUILT_IN_FAKES[kind] && entry?.demoSandbox !== true) {
          throw new ProviderConfigurationError(setting, 'demo');
        }
        continue;
      }
      if (env[setting] === 'fake') throw new ProviderConfigurationError(setting, 'fake');
      const entry = registry.get(registryKey(kind, env[setting] ?? ''));
      if (entry === undefined) {
        throw new ProviderConfigurationError(setting, 'unregistered');
      }
      if (!entry.productionApproved) throw new ProviderConfigurationError(setting, 'approval');
    }
  }
  const logger = opts.logger ?? consoleLogger;
  if (opts.dedupe === undefined && env.NODE_ENV === 'production') {
    logger.warn(
      'buildContainer: no DedupeStore passed in production; dedupeKey only de-duplicates within this process',
    );
  }
  const dedupe = opts.dedupe ?? new MemoryDedupeStore();
  const blob = new S3BlobStore(env);
  const ctx: AdapterContext = {
    env,
    blob,
    fakeState: opts.fakeState ?? new MemoryFakeStateStore(),
  };
  return {
    blob,
    queue: new SqsQueue({
      env,
      dedupe,
      ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
    }),
    llm: resolveAdapter('llm', ctx),
    embedding: resolveAdapter('embedding', ctx),
    identity: resolveAdapter('identity', ctx),
    esign: resolveAdapter('esign', ctx),
    transcription: resolveAdapter('transcription', ctx),
    email: createEmailPort(env),
    dedupe,
  };
}
