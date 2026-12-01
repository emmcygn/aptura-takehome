import { randomUUID } from 'node:crypto';

export const maintenanceUrl = 'postgres://aptura:aptura@localhost:5433/postgres';
export const queueEndpoint = 'http://localhost:9324';
export const bucketEndpoint = 'http://localhost:9000';
export const region = 'us-east-1';
export const bucketCredentials = { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' };
export const seedPassword = 'aptura-e2e-password';

export const ports = { api: 4000, expert: 5173, ops: 5174 } as const;
export type App = 'expert' | 'ops';
export const origin = (app: keyof typeof ports) => `http://localhost:${ports[app]}`;

export function runSettings(id = randomUUID().replaceAll('-', '')) {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('Invalid browser test run identifier');
  return {
    resourceName: `aptura-e2e-${id}`,
    emailFrom: `Aptura E2E <no-reply+${id}@aptura.test>`,
    sessionSecret: randomUUID() + randomUUID(),
  };
}
export type RunSettings = ReturnType<typeof runSettings>;

export function assertDatabaseUrl(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    !/^\/aptura_test_[0-9a-f]{32}$/.test(url.pathname) ||
    new URL(url.pathname, maintenanceUrl).href !== url.href
  ) {
    throw new Error('Refusing to use a non-test database');
  }
}

export function assertResourceName(name: string) {
  if (!/^aptura-e2e-[0-9a-f]{32}$/.test(name)) {
    throw new Error('Refusing to use a resource name outside browser tests');
  }
}

export function assertQueueUrl(value: string, name: string) {
  assertResourceName(name);
  if (value !== `${queueEndpoint}/000000000000/${name}`) {
    throw new Error('Refusing to use a queue outside this run');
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
    EMBEDDING_PROVIDER: 'fake',
    IDENTITY_PROVIDER: 'fake',
    ESIGN_PROVIDER: 'fake',
    TRANSCRIPTION_PROVIDER: 'fake',
  } as const;
}

export const appEnv = { NODE_ENV: 'production' } as const;

export class Cleanup {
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
        await action();
      } catch {
        failures.push(name);
      }
    }
    if (failures.length) throw new Error(`Cleanup failed for ${failures.join(', ')}`);
  }
}
