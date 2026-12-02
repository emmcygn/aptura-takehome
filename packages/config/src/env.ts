import { z } from 'zod';
import { demoProblems } from './demo.js';
import { resolveEnvSource, type EnvSource } from './env-files.js';

/** Treat empty strings (as left in `.env` files) as unset. */
const emptyToUndefined = (value: unknown): unknown => (value === '' ? undefined : value);

const optionalString = z.preprocess(emptyToUndefined, z.string().min(1).optional());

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

    API_URL: appUrl,
    EXPERT_APP_URL: appUrl,
    OPS_APP_URL: appUrl,

    SESSION_SECRET: z.string().min(32, 'must be at least 32 characters'),
    SEED_PASSWORD: z.string().min(1),

    LLM_PROVIDER: z.string().min(1),
    ANTHROPIC_API_KEY: optionalString,
    /**
     * Reading CVs. Off unless set. `demo` makes labelled demo suggestions and
     * calls nothing. `anthropic` sends CV text to Claude.
     */
    CV_PARSING: z.preprocess(emptyToUndefined, z.enum(['off', 'demo', 'anthropic']).optional()),
    EMBEDDING_PROVIDER: z.string().min(1),
    IDENTITY_PROVIDER: z.string().min(1),
    ESIGN_PROVIDER: z.string().min(1),
    TRANSCRIPTION_PROVIDER: z.string().min(1),

    /**
     * Off unless set. Only for the short AWS demo (docs/demo-mode-proposal.md):
     * allows the built-in fakes and demo data in production, for one exact
     * deployment. Every other production protection stays on.
     */
    DEMO_DEPLOYMENT_ID: optionalString,
  })
  .superRefine((env, ctx) => {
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
    if (env.CV_PARSING === 'demo' && env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['CV_PARSING'],
        message: 'cannot be demo in production',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

/**
 * Parse and validate environment variables. This is the only place in the
 * codebase that interprets `process.env`; everything else receives an `Env`.
 * Without an argument it also reads the development env files (see
 * `resolveEnvSource`). Error messages name variables, never their values.
 */
export function loadEnv(source: EnvSource = resolveEnvSource(process.env)): Env {
  const configured = { ...source };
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
