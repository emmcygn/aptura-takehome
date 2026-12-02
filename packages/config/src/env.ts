import { z } from 'zod';
import { demoProblems } from './demo.js';
import { resolveEnvSource, type EnvSource } from './env-files.js';

/** Treat empty strings (as left in `.env` files) as unset. */
const emptyToUndefined = (value: unknown): unknown => (value === '' ? undefined : value);

const optionalString = z.preprocess(emptyToUndefined, z.string().min(1).optional());

/** DocuSign's developer sandbox. The only base URI the docusign adapter accepts. */
export const DOCUSIGN_SANDBOX_BASE_URI = 'https://demo.docusign.net';

const appUrl = z.url().refine((value) => {
  const url = URL.parse(value);
  return (
    url !== null &&
    ['http:', 'https:'].includes(url.protocol) &&
    url.username === '' &&
    url.password === ''
  );
}, 'must be an HTTP or HTTPS URL without credentials');

const providerSettings = [
  'LLM_PROVIDER',
  'EMBEDDING_PROVIDER',
  'IDENTITY_PROVIDER',
  'ESIGN_PROVIDER',
  'TRANSCRIPTION_PROVIDER',
] as const;

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    DATABASE_URL: z.string().min(1),

    S3_ENDPOINT: z.preprocess(emptyToUndefined, z.url().optional()),
    S3_REGION: z.string().min(1),
    S3_BUCKET: z.string().min(1),
    S3_ACCESS_KEY_ID: optionalString,
    S3_SECRET_ACCESS_KEY: optionalString,

    SQS_ENDPOINT: z.preprocess(emptyToUndefined, z.url().optional()),
    SQS_QUEUE_URL: z.url(),
    /** Falls back to S3_REGION where unset. */
    SQS_REGION: optionalString,

    SMTP_URL: z.string().min(1),
    EMAIL_FROM: z.string().min(1),
    /**
     * `smtp` (default) sends through SMTP_URL, which is Mailpit locally. `resend` sends through
     * Resend's API with RESEND_API_KEY, and only with EMAIL_REDIRECT_TO set (docs/email.md).
     */
    EMAIL_TRANSPORT: z.preprocess(emptyToUndefined, z.enum(['smtp', 'resend']).default('smtp')),
    RESEND_API_KEY: optionalString,
    /**
     * When set, every email goes to this one address, whoever it was for. The original
     * recipient is shown, masked, in the subject and body. Required with `resend`.
     */
    EMAIL_REDIRECT_TO: z.preprocess(emptyToUndefined, z.email().optional()),
    /**
     * The sender's real postal address, printed in every email footer (CAN-SPAM, PECR
     * reg 23). Unset, emails print a marked placeholder; production outside the approved
     * demo refuses to send email without a real one (C55, `postalAddressProblem`).
     */
    POSTAL_ADDRESS: z.preprocess(emptyToUndefined, z.string().trim().min(10).max(200).optional()),

    API_URL: appUrl,
    EXPERT_APP_URL: appUrl,
    OPS_APP_URL: appUrl,

    SESSION_SECRET: z.string().min(32, 'must be at least 32 characters'),
    /**
     * Encrypts intake partner keys at rest (AES-256-GCM): 32 random bytes,
     * base64. Partners sign with HMAC, so the server needs each raw key back,
     * and a hash would not do. Outside production an unset value falls back to
     * a key derived from SESSION_SECRET; in production partner keys stay off
     * until it is set (docs/intake.md#partner-keys-and-cli). The trailing `=`
     * is optional: AWS stacks generate 43 base64 characters without it.
     */
    INTAKE_KEY_ENCRYPTION_KEY: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^[A-Za-z0-9+/]{43}=?$/, 'must be 32 bytes, base64 encoded')
        .optional(),
    ),
    SEED_PASSWORD: z.string().min(1),

    LLM_PROVIDER: z.string().min(1),
    ANTHROPIC_API_KEY: optionalString,
    /**
     * Reading CVs. Off unless set. `demo` makes labelled demo suggestions and
     * calls nothing. `anthropic` sends CV text to Claude through `LLM_PROVIDER`.
     * `claude` sends only made-up demo CVs to a small, cheap Claude model with
     * `ANTHROPIC_API_KEY`, and falls back to the demo reader without a key or
     * on any failure. In production it's only for the short AWS demo.
     */
    CV_PARSING: z.preprocess(
      emptyToUndefined,
      z.enum(['off', 'demo', 'anthropic', 'claude']).optional(),
    ),
    /**
     * The AI assessor that grades expert work for the quality module. `fake`
     * (the default) scores from text features and calls nothing. `claude`
     * lets ops grade with a small Claude model and `ANTHROPIC_API_KEY`: the
     * eval page's made-up samples, rubric anchors and work ops pastes in. It
     * falls back to the fake without a key or on any failure.
     */
    QUALITY_ASSESSOR: z.preprocess(emptyToUndefined, z.enum(['fake', 'claude']).default('fake')),
    /**
     * Multi-step outreach sequences and the HTML email template builder (docs/outbound.md).
     * `off` (the default): no routes, no worker schedule, no ops links, and nothing reads or
     * writes the sequence and builder tables. `on` turns all of it on.
     */
    OUTREACH_SEQUENCES: z.preprocess(emptyToUndefined, z.enum(['on', 'off']).default('off')),
    EMBEDDING_PROVIDER: z.string().min(1),
    IDENTITY_PROVIDER: z.string().min(1),
    ESIGN_PROVIDER: z.string().min(1),
    TRANSCRIPTION_PROVIDER: z.string().min(1),

    /**
     * DocuSign sandbox for `ESIGN_PROVIDER=docusign` (docs/compliance.md). Read
     * from Secrets Manager on AWS. Missing or invalid values fall back to the
     * fake with a warning. Only the developer sandbox base URI is accepted.
     */
    DOCUSIGN_INTEGRATION_KEY: optionalString,
    DOCUSIGN_USER_ID: optionalString,
    DOCUSIGN_ACCOUNT_ID: optionalString,
    /** RSA private key (PEM) for the JWT grant. */
    DOCUSIGN_PRIVATE_KEY: optionalString,
    DOCUSIGN_BASE_URI: z.preprocess(
      emptyToUndefined,
      z.string().default(DOCUSIGN_SANDBOX_BASE_URI),
    ),
    /** Connect HMAC key: verifies `X-DocuSign-Signature-*` on the webhook. */
    DOCUSIGN_HMAC_KEY: optionalString,
    /**
     * Stripe Identity in test mode for `IDENTITY_PROVIDER=stripe_identity`.
     * Only a test-mode key (`sk_test_...`) is accepted; a live key falls back
     * to the fake.
     */
    STRIPE_SECRET_KEY: optionalString,
    /** Verifies the `Stripe-Signature` header on the webhook (`whsec_...`). */
    STRIPE_WEBHOOK_SECRET: optionalString,

    /**
     * Off unless set. Only for the short AWS demo (docs/demo-mode-proposal.md):
     * allows the built-in fakes and demo data in production, for one exact
     * deployment. Every other production protection stays on.
     */
    DEMO_DEPLOYMENT_ID: optionalString,
  })
  .superRefine((env, ctx) => {
    if (env.EMAIL_TRANSPORT === 'resend') {
      // The safety redirect: Resend never starts without one inbox to send everything to.
      if (env.EMAIL_REDIRECT_TO === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['EMAIL_REDIRECT_TO'],
          message: 'is required when EMAIL_TRANSPORT=resend',
        });
      }
      if (env.RESEND_API_KEY === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['RESEND_API_KEY'],
          message: 'is required when EMAIL_TRANSPORT=resend',
        });
      }
    }
    if (env.LLM_PROVIDER === 'anthropic' && env.ANTHROPIC_API_KEY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['ANTHROPIC_API_KEY'],
        message: 'is required when LLM_PROVIDER=anthropic',
      });
    }
    if (env.CV_PARSING === 'anthropic' && env.LLM_PROVIDER !== 'anthropic') {
      ctx.addIssue({
        code: 'custom',
        path: ['CV_PARSING'],
        message: 'can only be anthropic when LLM_PROVIDER=anthropic',
      });
    }
    if (env.DEMO_DEPLOYMENT_ID !== undefined) {
      const problems = demoProblems(env);
      if (problems.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['DEMO_DEPLOYMENT_ID'],
          message: problems.join('; '),
        });
      }
    }
    if (
      env.CV_PARSING === 'claude' &&
      env.NODE_ENV === 'production' &&
      env.DEMO_DEPLOYMENT_ID === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['CV_PARSING'],
        message: 'can only be claude in production on the short AWS demo',
      });
    }
    if (env.CV_PARSING === 'demo' && env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['CV_PARSING'],
        message: 'cannot be demo in production',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Settings that hold provider keys. A placeholder value counts as unset. */
const PROVIDER_KEY_SETTINGS = [
  'DOCUSIGN_INTEGRATION_KEY',
  'DOCUSIGN_USER_ID',
  'DOCUSIGN_ACCOUNT_ID',
  'DOCUSIGN_PRIVATE_KEY',
  'DOCUSIGN_HMAC_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
] as const;

/**
 * What the AWS stacks put in a key secret until someone pastes the real key
 * (docs/deploy-production.md). A key with this value counts as unset.
 */
export const SECRET_PLACEHOLDER = 'REPLACE_ME';

/** Never sends: `.invalid` never resolves. The demo stack uses it too. */
const NO_SEND_SMTP_URL = 'smtps://mail.invalid:465';

/**
 * A key secret still holding the placeholder falls back safely instead of
 * failing startup: no Anthropic key means demo CV suggestions, and Resend
 * without a key goes back to SMTP. The redirect inbox still applies. An SMTP
 * URL still holding placeholder credentials becomes one that never sends.
 */
function dropPlaceholderSecrets(configured: EnvSource): void {
  const isPlaceholder = (value: string | undefined) => value?.trim() === SECRET_PLACEHOLDER;
  if (isPlaceholder(configured['ANTHROPIC_API_KEY'])) delete configured['ANTHROPIC_API_KEY'];
  for (const name of PROVIDER_KEY_SETTINGS) {
    if (isPlaceholder(configured[name])) delete configured[name];
  }
  if (isPlaceholder(configured['RESEND_API_KEY'])) {
    delete configured['RESEND_API_KEY'];
    if (configured['EMAIL_TRANSPORT'] === 'resend') configured['EMAIL_TRANSPORT'] = 'smtp';
  }
  if (configured['SMTP_URL']?.includes(`//${SECRET_PLACEHOLDER}:`)) {
    configured['SMTP_URL'] = NO_SEND_SMTP_URL;
  }
}

/**
 * Parse and validate environment variables. This is the only place in the
 * codebase that interprets `process.env`; everything else receives an `Env`.
 * Without an argument it also reads the development env files (see
 * `resolveEnvSource`). Error messages name variables, never their values.
 */
export function loadEnv(source: EnvSource = resolveEnvSource(process.env)): Env {
  const configured = { ...source };
  dropPlaceholderSecrets(configured);
  if (configured.NODE_ENV !== 'production') {
    for (const setting of providerSettings) configured[setting] ??= 'fake';
  }
  const result = envSchema.safeParse(configured);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n  ');
    throw new Error(`Invalid environment configuration:\n  ${details}`);
  }
  return result.data;
}

/**
 * The key for one paid run of the CV eval (docs/cv-parser.md). The app never
 * uses it. This reads only this variable, never an env file.
 */
export function readCvEvalKey(source: EnvSource = process.env): string | undefined {
  return source['CV_EVAL_API_KEY'];
}
