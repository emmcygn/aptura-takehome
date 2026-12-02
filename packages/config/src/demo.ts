import { createHash } from 'node:crypto';
import type { Env } from './env.js';

const PROVIDERS = [
  'LLM_PROVIDER',
  'EMBEDDING_PROVIDER',
  'IDENTITY_PROVIDER',
  'ESIGN_PROVIDER',
  'TRANSCRIPTION_PROVIDER',
] as const;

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
  | (typeof PROVIDERS)[number]
>;

const CLOUDFRONT_SITE = /^https:\/\/d[a-z0-9]+\.cloudfront\.net$/;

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
    if (env[name] !== 'fake') problems.push(`needs ${name}=fake`);
  }
  for (const name of [
    'ANTHROPIC_API_KEY',
    'S3_ENDPOINT',
    'SQS_ENDPOINT',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
  ] as const) {
    if (env[name] !== undefined) problems.push(`needs ${name} unset`);
  }
  if (env.CV_PARSING !== undefined && env.CV_PARSING !== 'off')
    problems.push('needs CV_PARSING off');
  for (const name of ['EXPERT_APP_URL', 'OPS_APP_URL'] as const) {
    if (!CLOUDFRONT_SITE.test(env[name])) problems.push(`needs ${name} to be a CloudFront site`);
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
