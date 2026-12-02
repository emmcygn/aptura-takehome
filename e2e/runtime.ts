import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

export class RunnerError extends Error {}

export const maintenanceUrl = 'postgres://aptura:aptura@localhost:5433/postgres';
export const queueEndpoint = 'http://localhost:9324';
export const bucketEndpoint = 'http://localhost:9000';
export const region = 'us-east-1';
export const bucketCredentials = { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' };
export const seedPassword = 'aptura-e2e-password';

export const ports = { api: 4000, expert: 5173, ops: 5174 } as const;
export type App = 'expert' | 'ops';
export const origin = (app: keyof typeof ports) => `http://localhost:${ports[app]}`;

function assertRunId(id: string) {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new RunnerError('Invalid browser test run identifier');
}

export function runSettings(id = randomBytes(16).toString('hex')) {
  assertRunId(id);
  return {
    id,
    outputDir: `e2e/test-results/${id}`,
    databaseName: `aptura_test_${id}`,
    databaseUrl: new URL(`/aptura_test_${id}`, maintenanceUrl).href,
    resourceName: `aptura-e2e-${id}`,
    emailFrom: `Aptura E2E <no-reply+${id}@aptura.test>`,
    sessionSecret: randomUUID() + randomUUID(),
  };
}
export type RunSettings = ReturnType<typeof runSettings>;

export async function reserveArtifacts(suiteDir: string, id: string) {
  assertRunId(id);
  const parent = join(suiteDir, 'test-results');
  await mkdir(parent, { recursive: true });
  if ((await realpath(parent)) !== parent) {
    throw new RunnerError('E2E artifact directory must be inside e2e/');
  }
  const output = join(parent, id);
  await mkdir(output);
  return output;
}

export function assertDatabaseUrl(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    !/^\/aptura_test_[0-9a-f]{32}$/.test(url.pathname) ||
    new URL(url.pathname, maintenanceUrl).href !== url.href
  ) {
    throw new RunnerError('Refusing to use a non-test database');
  }
}

export function assertResourceName(name: string) {
  if (!/^aptura-e2e-[0-9a-f]{32}$/.test(name)) {
    throw new RunnerError('Refusing to use a resource name outside browser tests');
  }
}

export function assertQueueUrl(value: string, name: string) {
  assertResourceName(name);
  if (value !== `${queueEndpoint}/000000000000/${name}`) {
    throw new RunnerError('Refusing to use a queue outside this run');
  }
}

export function serviceEnv(settings: RunSettings, databaseUrl: string, queueUrl: string) {
  assertDatabaseUrl(databaseUrl);
  assertQueueUrl(queueUrl, settings.resourceName);
  return {
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    SQS_ENDPOINT: queueEndpoint,
    SQS_QUEUE_URL: queueUrl,
    SQS_REGION: region,
    S3_ENDPOINT: bucketEndpoint,
    S3_BUCKET: settings.resourceName,
    S3_REGION: region,
    S3_ACCESS_KEY_ID: bucketCredentials.accessKeyId,
    S3_SECRET_ACCESS_KEY: bucketCredentials.secretAccessKey,
    SMTP_URL: 'smtp://localhost:1025',
    EMAIL_FROM: settings.emailFrom,
    API_URL: origin('api'),
    EXPERT_APP_URL: origin('expert'),
    OPS_APP_URL: origin('ops'),
    SESSION_SECRET: settings.sessionSecret,
    SEED_PASSWORD: seedPassword,
    LLM_PROVIDER: 'fake',
    // Labelled demo suggestions. They need no key and call nothing.
    CV_PARSING: 'demo',
    EMBEDDING_PROVIDER: 'fake',
    IDENTITY_PROVIDER: 'fake',
    ESIGN_PROVIDER: 'fake',
    TRANSCRIPTION_PROVIDER: 'fake',
    // On in browser tests only: e2e/sequences.spec.ts. Off everywhere else by default.
    OUTREACH_SEQUENCES: 'on',
  } as const;
}

export const appEnv = { NODE_ENV: 'production' } as const;

export function awsFileEnv(emptyFile: string) {
  return { AWS_CONFIG_FILE: emptyFile, AWS_SHARED_CREDENTIALS_FILE: emptyFile };
}

export async function within<T>(
  label: string,
  timeout: number,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new RunnerError(`${label} timed out`)), timeout);
  const abort = () => reject(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([promise, action()]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function provisionResource(
  cleanup: Cleanup,
  label: string,
  name: string,
  create: (name: string) => Promise<void>,
  remove: (name: string) => Promise<void>,
  preflight?: () => Promise<void>,
) {
  if (preflight) await preflight();
  // Creation may succeed remotely even when its response never reaches us.
  cleanup.add(label, () => remove(name));
  return create(name);
}

export class Cleanup {
  constructor(private readonly timeout = 45_000) {}

  private readonly steps: { name: string; action: () => Promise<void> }[] = [];
  private result: Promise<void> | undefined;

  add(name: string, action: () => Promise<void>) {
    this.steps.push({ name, action });
  }

  run() {
    this.result ??= this.runSteps();
    return this.result;
  }

  private async runSteps() {
    const failures: string[] = [];
    for (const { name, action } of this.steps.reverse()) {
      try {
        await within(name, this.timeout, action);
      } catch {
        failures.push(name);
      }
    }
    if (failures.length) throw new RunnerError(`Cleanup failed for ${failures.join(', ')}`);
  }
}
