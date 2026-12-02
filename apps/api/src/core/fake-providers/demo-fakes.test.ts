import { createHash } from 'node:crypto';
import { loadEnv } from '@aptura/config';
import type { Db } from '@aptura/db';
import {
  buildContainer,
  FakeESign,
  FakeIdentity,
  MemoryBlobStore,
  MemoryFakeStateStore,
} from '@aptura/ports';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FakeAssessor } from '../../modules/quality/assessor.js';
import { fakeProvider } from '../../modules/payouts/provider.js';
import { demoFake } from '../demo.js';

/*
 * Every built-in fake, built and called with the AWS demo's settings:
 * NODE_ENV=production plus the checked DEMO_DEPLOYMENT_ID. Swarm B1 and the
 * bank-details 500 were both fakes that worked locally and failed here.
 */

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
const demo = loadEnv({ ...base, DEMO_DEPLOYMENT_ID: id });
const production = loadEnv(base);

const envelope = {
  operationId: '11431ac3-be04-4e89-bb61-21124e46b3a5',
  contractId: 'contract-1',
  html: '<h1>Services Agreement</h1><p>The Expert agrees to the terms.</p>',
  signer: { name: 'Tara Demo', email: 'tara@example.test' },
  returnUrl: `${expert}/onboarding`,
};

describe('every fake provider on the AWS demo', () => {
  it('builds and calls each container fake', async () => {
    const ports = buildContainer(demo);
    await expect(
      ports.llm.generateObject({
        purpose: 'demo-check',
        system: '',
        prompt: 'hello',
        schema: z.object({ ok: z.boolean() }),
      }),
    ).resolves.toHaveProperty('ok');
    await expect(ports.embedding.embed(['hello'])).resolves.toHaveLength(1);
    await expect(ports.transcription.transcribe('video/x.mp4')).resolves.toBeDefined();
    const session = await ports.identity.createSession({
      operationId: envelope.operationId,
      expertId: '01a23725-b117-7761-a393-2b6d09a26baf',
      returnUrl: envelope.returnUrl,
    });
    expect(session.url.startsWith(`${expert}/fake/identity/`)).toBe(true);
    const sent = await ports.esign.createEnvelope(envelope);
    expect(sent.signUrl.startsWith(`${expert}/fake/sign/`)).toBe(true);
  });

  it('signs a contract with the e-sign fake the API builds, and the PDF lands under document/contracts/', async () => {
    const store = new MemoryFakeStateStore();
    const blob = new MemoryBlobStore();
    const esign = demoFake(
      demo,
      () => new FakeESign({ env: demo, expertAppUrl: expert, blob, store }),
    );
    const { providerRef } = await esign.createEnvelope(envelope);
    const signed = await esign.resolve(providerRef, 'signed');
    expect(signed.status).toBe('signed');
    // The API task role must be allowed to PutObject here (infra API_PUT_PREFIXES).
    expect(signed.signedPdfKey).toMatch(/^document\/contracts\/.+-signed\.pdf$/);
    expect(await esign.getEnvelope(providerRef)).toMatchObject({ status: 'signed' });
  });

  it('answers the identity check with the identity fake the API builds', async () => {
    const store = new MemoryFakeStateStore();
    const identity = demoFake(
      demo,
      () => new FakeIdentity({ env: demo, expertAppUrl: expert, store }),
    );
    const { providerRef } = await identity.createSession({
      operationId: envelope.operationId,
      expertId: '01a23725-b117-7761-a393-2b6d09a26baf',
      returnUrl: envelope.returnUrl,
    });
    await identity.resolve(providerRef, { status: 'approved' });
    await expect(identity.getResult(providerRef)).resolves.toMatchObject({ status: 'approved' });
  });

  it('gives the payouts fake its bank-details link', async () => {
    const url = await fakeProvider({ db: {} as Db, env: demo }).recipientOnboardingUrl({
      recipientRef: 'fake-rcp-1',
      returnUrl: `${expert}/onboarding`,
    });
    expect(url.startsWith(`${expert}/fake/payouts/fake-rcp-1`)).toBe(true);
  });

  it('grades with the assessor fake, which needs no demo check', async () => {
    const grade = await new FakeAssessor().assess({
      taskRef: 't1',
      outputText: 'A short answer.',
      reference: null,
    });
    expect(grade.assessor).toBe('fake-v1');
  });

  it('still refuses every fake in real production', () => {
    expect(() => buildContainer(production)).toThrow(/cannot be fake in production/);
    expect(() =>
      demoFake(production, () => new FakeIdentity({ env: production, expertAppUrl: expert })),
    ).toThrow(/disabled in production/);
  });
});
