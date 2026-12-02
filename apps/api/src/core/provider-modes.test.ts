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
      env: { NODE_ENV: 'development', EMAIL_REDIRECT_TO: undefined },
      ports: ports(as(FakeIdentity), as(FakeESign), new MemoryEmail()),
    });
    expect(modes).toEqual({
      payouts: 'practice',
      identity: 'practice',
      esign: 'practice',
      sourcing: 'practice',
      sequences: 'practice',
    });
  });

  it('calls the Stripe and DocuSign sandboxes, and redirected email, test', () => {
    const modes = providerModes({
      env: { NODE_ENV: 'production', EMAIL_REDIRECT_TO: 'inbox@example.test' },
      ports: ports(
        as(StripeIdentity),
        as(DocuSignESign),
        new RedirectEmail(new MemoryEmail(), 'inbox@example.test'),
      ),
    });
    expect(modes).toMatchObject({ identity: 'test', esign: 'test', sequences: 'test' });
  });

  it('calls anything else live, so the practice notices go away', () => {
    const modes = providerModes({
      env: { NODE_ENV: 'production', EMAIL_REDIRECT_TO: undefined },
      ports: ports({}, {}, new MemoryEmail()),
    });
    expect(modes).toMatchObject({ identity: 'live', esign: 'live', sequences: 'live' });
  });
});
