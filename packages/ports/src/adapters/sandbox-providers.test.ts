import { generateKeyPairSync } from 'node:crypto';
import type { Env } from '@aptura/config';
import { describe, expect, it, vi } from 'vitest';
import type { AdapterContext } from '../container.js';
import { DocuSignESign } from './docusign-esign.js';
import { FakeESign } from './fake-esign.js';
import { FakeIdentity } from './fake-identity.js';
import { MemoryFakeStateStore } from './fake-state.js';
import { MemoryBlobStore } from './memory-blob.js';
import { StripeIdentity } from './stripe-identity.js';
import { createDocuSignOrFake, createStripeIdentityOrFake } from './sandbox-providers.js';

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

function context(extra: Partial<Env>): AdapterContext {
  return {
    env: {
      NODE_ENV: 'test',
      EXPERT_APP_URL: 'http://localhost:5173',
      DOCUSIGN_BASE_URI: 'https://demo.docusign.net',
      ...extra,
    } as Env,
    blob: new MemoryBlobStore(),
    fakeState: new MemoryFakeStateStore(),
  };
}

const docusign: Partial<Env> = {
  DOCUSIGN_INTEGRATION_KEY: 'ik',
  DOCUSIGN_USER_ID: '0b7c6a52-0000-4000-8000-000000000002',
  DOCUSIGN_ACCOUNT_ID: '0b7c6a52-0000-4000-8000-000000000001',
  DOCUSIGN_PRIVATE_KEY: PEM,
  DOCUSIGN_HMAC_KEY: 'hmac',
};

const stripe: Partial<Env> = {
  STRIPE_SECRET_KEY: 'sk_test_x',
  STRIPE_WEBHOOK_SECRET: 'whsec_x',
};

describe('sandbox provider fallback', () => {
  it('uses DocuSign with full sandbox keys', () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    expect(createDocuSignOrFake(context(docusign), logger)).toBeInstanceOf(DocuSignESign);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('falls back to the fake with a warning when DocuSign keys are missing or invalid', () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    expect(createDocuSignOrFake(context({}), logger)).toBeInstanceOf(FakeESign);
    const bad = createDocuSignOrFake(
      context({ ...docusign, DOCUSIGN_PRIVATE_KEY: 'secret-not-a-pem' }),
      logger,
    );
    expect(bad).toBeInstanceOf(FakeESign);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[1]![0]).toContain('DOCUSIGN_PRIVATE_KEY');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-not-a-pem');
  });

  it('refuses a production DocuSign base URI', () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const port = createDocuSignOrFake(
      context({ ...docusign, DOCUSIGN_BASE_URI: 'https://na3.docusign.net' }),
      logger,
    );
    expect(port).toBeInstanceOf(FakeESign);
  });

  it('uses Stripe Identity with test keys and falls back without them or with a live key', () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    expect(createStripeIdentityOrFake(context(stripe), logger)).toBeInstanceOf(StripeIdentity);
    expect(createStripeIdentityOrFake(context({}), logger)).toBeInstanceOf(FakeIdentity);
    expect(
      createStripeIdentityOrFake(context({ ...stripe, STRIPE_SECRET_KEY: 'sk_live_x' }), logger),
    ).toBeInstanceOf(FakeIdentity);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('sk_live_x');
  });
});
