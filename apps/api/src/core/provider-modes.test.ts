import {
  DocuSignESign,
  FakeESign,
  FakeIdentity,
  MemoryEmail,
  RedirectEmail,
  StripeIdentity,
  type Ports,
} from '@aptura/ports';
import { describe, expect, it } from 'vitest';
import { providerModes } from './provider-modes.js';

/** Stand-ins with the right class, without starting a real adapter. */
const as = <T>(type: { prototype: T }) => Object.create(type.prototype as object) as T;

function ports(identity: unknown, esign: unknown, email: unknown) {
  return { identity, esign, email } as Pick<Ports, 'identity' | 'esign' | 'email'>;
}

describe('providerModes (C21)', () => {
  it('calls the built-in fakes practice, and payouts and sourcing always practice today', () => {
    const modes = providerModes({
      env: {
        NODE_ENV: 'development',
        EMAIL_REDIRECT_TO: undefined,
        OUTREACH_SEQUENCES: 'off',
        CV_PARSING: undefined,
        LLM_PROVIDER: 'fake',
        DEMO_DEPLOYMENT_ID: undefined,
        QUALITY_ASSESSOR: 'fake',
        ANTHROPIC_API_KEY: undefined,
      },
      ports: ports(as(FakeIdentity), as(FakeESign), new MemoryEmail()),
    });
    expect(modes).toEqual({
      cv: 'practice',
      quality: 'practice',
      email: 'practice',
      payouts: 'practice',
      identity: 'practice',
      esign: 'practice',
      sourcing: 'practice',
      sequences: 'practice',
    });
  });

  it('calls the Stripe and DocuSign sandboxes, and redirected email, test', () => {
    const modes = providerModes({
      env: {
        NODE_ENV: 'production',
        EMAIL_REDIRECT_TO: 'inbox@example.test',
        OUTREACH_SEQUENCES: 'on',
        CV_PARSING: 'claude',
        LLM_PROVIDER: 'fake',
        DEMO_DEPLOYMENT_ID: 'demo-1',
        QUALITY_ASSESSOR: 'claude',
        ANTHROPIC_API_KEY: 'configured-key',
      },
      ports: ports(
        as(StripeIdentity),
        as(DocuSignESign),
        new RedirectEmail(new MemoryEmail(), 'inbox@example.test'),
      ),
    });
    expect(modes).toMatchObject({
      cv: 'live',
      quality: 'live',
      email: 'test',
      identity: 'test',
      esign: 'test',
      sequences: 'test',
    });
  });

  it('calls anything else live, so the practice notices go away', () => {
    const modes = providerModes({
      env: {
        NODE_ENV: 'production',
        EMAIL_REDIRECT_TO: undefined,
        OUTREACH_SEQUENCES: 'off',
        CV_PARSING: 'off',
        LLM_PROVIDER: 'fake',
        DEMO_DEPLOYMENT_ID: undefined,
        QUALITY_ASSESSOR: 'fake',
        ANTHROPIC_API_KEY: undefined,
      },
      ports: ports({}, {}, new MemoryEmail()),
    });
    expect(modes).toMatchObject({
      email: 'live',
      identity: 'live',
      esign: 'live',
      sequences: 'practice',
    });
  });
});
