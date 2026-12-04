import type { Env } from '@aptura/config';
import {
  DocuSignESign,
  FakeESign,
  FakeIdentity,
  RedirectEmail,
  StripeIdentity,
  type Ports,
} from '@aptura/ports';
import { claudeAssessorStatus } from '../modules/quality/assessor.js';
import { cvMode } from '../modules/profiles/cv/reader.js';
import { publicProcedure, router } from '../trpc.js';

/*
 * One answer to "is this provider real?" for every practice notice (C21, PM-1).
 *
 *   practice  a built-in stand-in: nothing real happens
 *   test      the real provider's sandbox or test mode, or email held in the redirect inbox
 *   live      real money, real checks, real email
 *
 * Pages show their practice notice only while their provider is practice or test, so the
 * day a real provider is switched on, the "nothing is real" copy goes away with it.
 */

export const PROVIDER_MODE_KINDS = [
  'cv',
  'quality',
  'email',
  'payouts',
  'identity',
  'esign',
  'sourcing',
  'sequences',
] as const;
export type ProviderModeKind = (typeof PROVIDER_MODE_KINDS)[number];
export type ProviderMode = 'practice' | 'test' | 'live';
export type ProviderModes = Record<ProviderModeKind, ProviderMode>;

export function providerModes(deps: {
  env: Pick<
    Env,
    | 'NODE_ENV'
    | 'EMAIL_REDIRECT_TO'
    | 'OUTREACH_SEQUENCES'
    | 'CV_PARSING'
    | 'LLM_PROVIDER'
    | 'DEMO_DEPLOYMENT_ID'
    | 'QUALITY_ASSESSOR'
    | 'ANTHROPIC_API_KEY'
  >;
  ports: Pick<Ports, 'identity' | 'esign' | 'email'>;
}): ProviderModes {
  const { env, ports } = deps;
  const email: ProviderMode =
    ports.email instanceof RedirectEmail || env.EMAIL_REDIRECT_TO !== undefined
      ? 'test'
      : env.NODE_ENV === 'production'
        ? 'live'
        : 'practice';
  return {
    cv: cvMode(env) === 'anthropic' || cvMode(env) === 'claude' ? 'live' : 'practice',
    quality: claudeAssessorStatus(env).enabled ? 'live' : 'practice',
    email,
    // Only the fake payout provider exists (`modules/payouts/provider.ts`).
    payouts: 'practice',
    identity:
      ports.identity instanceof StripeIdentity
        ? 'test' // the adapter accepts only `sk_test_` keys
        : ports.identity instanceof FakeIdentity
          ? 'practice'
          : 'live',
    esign:
      ports.esign instanceof DocuSignESign
        ? 'test' // the adapter accepts only DocuSign's developer sandbox
        : ports.esign instanceof FakeESign
          ? 'practice'
          : 'live',
    // The sourcing agent is a stub that adds made-up rows (`modules/outreach/seed-data.ts`).
    sourcing: 'practice',
    sequences: env.OUTREACH_SEQUENCES === 'on' ? email : 'practice',
  };
}

/** True when a page should say its provider is not the real thing. */
export function isPracticeMode(mode: ProviderMode): boolean {
  return mode !== 'live';
}

export const systemRouter = router({
  /** Public: which providers are stand-ins, so every app can label them. No secrets. */
  providerModes: publicProcedure.query(({ ctx }) => providerModes(ctx)),
});
