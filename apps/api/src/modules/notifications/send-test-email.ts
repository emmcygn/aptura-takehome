import { loadEnv } from '@aptura/config';
import { createEmailPort, maskAddress } from '@aptura/ports';
import {
  isTemplateKey,
  renderTemplate,
  TEMPLATE_KEYS,
} from '../../core/email/templates/catalog.js';
import { SAMPLE_VARS } from '../../core/email/templates/samples.js';

/*
 * The deliverability check: sends one sample template through the configured transport,
 * to the redirect inbox only. Run it yourself (docs/email.md):
 *
 *   EMAIL_TRANSPORT=resend EMAIL_FROM='Aptura demo <onboarding@resend.dev>' \
 *     pnpm --filter @aptura/api email:test [template]
 *
 * It refuses to run without EMAIL_REDIRECT_TO, whatever the transport, so it can only
 * ever reach that one inbox. It prints the result and Resend's email ID, never the key.
 */

async function main() {
  const template = process.argv[2] ?? 'expert.welcome';
  if (!isTemplateKey(template)) {
    console.error(`Unknown template. Use one of: ${TEMPLATE_KEYS.join(', ')}`);
    process.exitCode = 2;
    return;
  }
  const env = loadEnv();
  if (env.EMAIL_REDIRECT_TO === undefined) {
    console.error('Set EMAIL_REDIRECT_TO first: the test email goes only to that inbox.');
    process.exitCode = 2;
    return;
  }
  const email = renderTemplate(template, SAMPLE_VARS[template]);
  const result = await createEmailPort(env).send({
    // Made-up recipient. The redirect sends it to EMAIL_REDIRECT_TO instead.
    to: 'lena.ortiz@example.com',
    ...email,
    idempotencyKey: `email-test-${template}-${Date.now()}`,
  });
  console.log(
    JSON.stringify({
      transport: env.EMAIL_TRANSPORT,
      template,
      redirectedTo: maskAddress(env.EMAIL_REDIRECT_TO),
      ...result,
    }),
  );
  if (result.status !== 'accepted') process.exitCode = 1;
}

main().catch((error: unknown) => {
  // Config errors name settings, never values.
  console.error(error instanceof Error ? error.message : 'The test email failed.');
  process.exitCode = 1;
});
