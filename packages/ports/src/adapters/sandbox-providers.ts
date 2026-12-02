import { registerAdapter, type AdapterContext } from '../container.js';
import type { ESignPort } from '../esign.js';
import type { IdentityPort } from '../identity.js';
import { consoleLogger, type Logger } from '../logger.js';
import { DocuSignESign, docuSignSettings } from './docusign-esign.js';
import { FakeESign } from './fake-esign.js';
import { FakeIdentity } from './fake-identity.js';
import { StripeIdentity, stripeIdentitySettings } from './stripe-identity.js';

const fakeESign = ({ env, blob, fakeState }: AdapterContext) =>
  new FakeESign({ env, expertAppUrl: env.EXPERT_APP_URL, blob, store: fakeState });

const fakeIdentity = ({ env, fakeState }: AdapterContext) =>
  new FakeIdentity({ env, expertAppUrl: env.EXPERT_APP_URL, store: fakeState });

/**
 * `ESIGN_PROVIDER=docusign`. Missing or invalid keys fall back to the fake
 * with a warning naming the settings (never their values), so the demo keeps
 * working until someone pastes the keys.
 */
export function createDocuSignOrFake(
  ctx: AdapterContext,
  logger: Logger = consoleLogger,
): ESignPort {
  const checked = docuSignSettings(ctx.env);
  if (!checked.ok) {
    logger.warn(`ESIGN_PROVIDER=docusign is using the fake: ${checked.problems.join('; ')}`);
    return fakeESign(ctx);
  }
  return new DocuSignESign({
    settings: checked.settings,
    blob: ctx.blob,
    expertAppUrl: ctx.env.EXPERT_APP_URL,
    legacy: fakeESign(ctx),
  });
}

/** `IDENTITY_PROVIDER=stripe_identity` (test mode), with the same fallback. */
export function createStripeIdentityOrFake(
  ctx: AdapterContext,
  logger: Logger = consoleLogger,
): IdentityPort {
  const checked = stripeIdentitySettings(ctx.env);
  if (!checked.ok) {
    logger.warn(
      `IDENTITY_PROVIDER=stripe_identity is using the fake: ${checked.problems.join('; ')}`,
    );
    return fakeIdentity(ctx);
  }
  return new StripeIdentity({
    settings: checked.settings,
    blob: ctx.blob,
    expertAppUrl: ctx.env.EXPERT_APP_URL,
    legacy: fakeIdentity(ctx),
  });
}

let registered = false;

/**
 * Makes `ESIGN_PROVIDER=docusign` and `IDENTITY_PROVIDER=stripe_identity` valid. Each
 * process calls this once at startup. Sandbox only: allowed on the AWS demo,
 * not approved for production.
 */
export function registerSandboxProviders(logger?: Logger): void {
  if (registered) return;
  registered = true;
  registerAdapter('esign', 'docusign', (ctx) => createDocuSignOrFake(ctx, logger), {
    demoSandbox: true,
  });
  registerAdapter('identity', 'stripe_identity', (ctx) => createStripeIdentityOrFake(ctx, logger), {
    demoSandbox: true,
  });
}
