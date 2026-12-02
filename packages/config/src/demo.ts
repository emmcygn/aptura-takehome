import { createHash } from 'node:crypto';
import type { Env } from './env.js';

const PROVIDERS = [
  'LLM_PROVIDER',
  'EMBEDDING_PROVIDER',
  'IDENTITY_PROVIDER',
  'ESIGN_PROVIDER',
  'TRANSCRIPTION_PROVIDER',
] as const;

/**
 * Real providers the demo may use, because they only ever talk to the
 * provider's sandbox: the adapters refuse anything else and fall back to the
 * fake (docs/compliance.md).
 */
export const SANDBOX_PROVIDERS: Partial<Record<(typeof PROVIDERS)[number], string>> = {
  ESIGN_PROVIDER: 'docusign',
  IDENTITY_PROVIDER: 'stripe_identity',
};

/** Every setting the demo check reads. */
export type DemoEnv = Pick<
  Env,
  | 'NODE_ENV'
  | 'DEMO_DEPLOYMENT_ID'
  | 'API_URL'
  | 'EXPERT_APP_URL'
  | 'OPS_APP_URL'
  | 'S3_BUCKET'
  | 'SQS_QUEUE_URL'
  | 'S3_ENDPOINT'
  | 'SQS_ENDPOINT'
  | 'S3_ACCESS_KEY_ID'
  | 'S3_SECRET_ACCESS_KEY'
  | 'ANTHROPIC_API_KEY'
  | 'CV_PARSING'
  | 'EMAIL_TRANSPORT'
  | 'RESEND_API_KEY'
  | 'EMAIL_REDIRECT_TO'
  | 'QUALITY_ASSESSOR'
  | (typeof PROVIDERS)[number]
>;

const CLOUDFRONT_SITE = /^https:\/\/d[a-z0-9]+\.cloudfront\.net$/;
/**
 * A custom domain kept for demos: exactly one label under a subdomain whose name
 * is or ends in `demo`, e.g. `https://app.apturademo.example.org`. The
 * deployment ID still pins the exact URLs.
 */
const DEMO_SUBDOMAIN_SITE = /^https:\/\/[a-z0-9-]+\.[a-z0-9]*demo\.(?:[a-z0-9-]+\.)+[a-z]{2,}$/;

/**
 * Ties demo mode to one deployment: its two sites, bucket and queue. It isn't a
 * secret. `infra/demo/host/release.sh` works it out the same way.
 */
export function demoDeploymentId(
  env: Pick<Env, 'EXPERT_APP_URL' | 'OPS_APP_URL' | 'S3_BUCKET' | 'SQS_QUEUE_URL'>,
): string {
  return createHash('sha256')
    .update(`${env.EXPERT_APP_URL}\n${env.OPS_APP_URL}\n${env.S3_BUCKET}\n${env.SQS_QUEUE_URL}\n`)
    .digest('hex');
}

/** Why these settings aren't an approved demo. Names settings, never values. */
export function demoProblems(env: DemoEnv): string[] {
  const problems: string[] = [];
  if (env.NODE_ENV !== 'production') problems.push('needs NODE_ENV=production');
  if (!/^[0-9a-f]{64}$/.test(env.DEMO_DEPLOYMENT_ID ?? '')) {
    problems.push('must be 64 lowercase hex characters');
  } else if (env.DEMO_DEPLOYMENT_ID !== demoDeploymentId(env)) {
    problems.push('does not match the sites, bucket and queue');
  }
  for (const name of PROVIDERS) {
    if (env[name] !== 'fake' && SANDBOX_PROVIDERS[name] !== env[name]) {
      problems.push(
        SANDBOX_PROVIDERS[name] === undefined
          ? `needs ${name}=fake`
          : `needs ${name}=fake or ${SANDBOX_PROVIDERS[name]}`,
      );
    }
  }
  // The key is only for the CV reader's `claude` mode and the quality module's
  // Claude assessor. Both fall back to offline fakes without it, and both send
  // only made-up demo text. Nothing else on the demo may call Claude.
  if (
    env.ANTHROPIC_API_KEY !== undefined &&
    env.CV_PARSING !== 'claude' &&
    env.QUALITY_ASSESSOR !== 'claude'
  ) {
    problems.push(
      'needs ANTHROPIC_API_KEY unset unless CV_PARSING=claude or QUALITY_ASSESSOR=claude',
    );
  }
  // Resend only ever sends to the one redirect inbox (env.ts refuses it without one).
  if (env.RESEND_API_KEY !== undefined && env.EMAIL_TRANSPORT !== 'resend') {
    problems.push('needs RESEND_API_KEY unset unless EMAIL_TRANSPORT=resend');
  }
  if (env.EMAIL_TRANSPORT === 'resend' && env.EMAIL_REDIRECT_TO === undefined) {
    problems.push('needs EMAIL_REDIRECT_TO with EMAIL_TRANSPORT=resend');
  }
  for (const name of [
    'S3_ENDPOINT',
    'SQS_ENDPOINT',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
  ] as const) {
    if (env[name] !== undefined) problems.push(`needs ${name} unset`);
  }
  if (env.CV_PARSING !== undefined && env.CV_PARSING !== 'off' && env.CV_PARSING !== 'claude')
    problems.push('needs CV_PARSING off or claude');
  for (const name of ['EXPERT_APP_URL', 'OPS_APP_URL'] as const) {
    if (!CLOUDFRONT_SITE.test(env[name]) && !DEMO_SUBDOMAIN_SITE.test(env[name])) {
      problems.push(`needs ${name} to be a CloudFront site or a demo subdomain`);
    }
  }
  if (env.EXPERT_APP_URL === env.OPS_APP_URL) problems.push('needs two different sites');
  if (env.API_URL !== `${env.EXPERT_APP_URL}/api`)
    problems.push('needs API_URL on the expert site');
  return problems;
}

/**
 * True only for this demo's exact, checked settings. It never turns off cookie,
 * origin, site or role checks. It only allows the built-in fakes and demo data.
 */
export function isApprovedDemo(env: DemoEnv): boolean {
  return env.DEMO_DEPLOYMENT_ID !== undefined && demoProblems(env).length === 0;
}
