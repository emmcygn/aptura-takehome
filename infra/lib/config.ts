/**
 * Deployment configuration. Everything here is a plain CDK context value
 * (`cdk synth -c key=value`, or `cdk.context.json`), so `synth` never needs
 * AWS credentials or lookups.
 */

export type Stage = 'dev' | 'staging' | 'prod';

export interface InfraConfig {
  stage: Stage;
  /** CloudFront certs and WAF must live in us-east-1, so everything does. */
  region: string;
  account: string;

  expertDomain: string;
  opsDomain: string;
  /** DNS name pointing at the ALB. Only CloudFront should ever call it. */
  apiDomain: string;
  /** ACM cert for `apiDomain` (same region as the ALB). */
  albCertificateArn: string;
  /** ACM cert covering `expertDomain` and `opsDomain` (us-east-1). */
  cloudfrontCertificateArn: string;
  /** IPv4 CIDRs allowed to reach the ops distribution. Empty = nobody. */
  opsAllowedCidrs: string[];

  emailDomain: string;
  emailFrom: string;
  alertEmail: string | undefined;

  /** Tag of the `api` and `worker` images in ECR. */
  imageTag: string;

  llmProvider: 'fake' | 'anthropic' | 'unconfigured';
  embeddingProvider: string;
  identityProvider: string;
  esignProvider: string;
  transcriptionProvider: string;
}

export const PLACEHOLDER_CERT_ARN =
  'arn:aws:acm:us-east-1:000000000000:certificate/00000000-0000-0000-0000-000000000000';

type ContextReader = (key: string) => unknown;

const str = (read: ContextReader, key: string, fallback: string): string => {
  const value = read(key);
  return typeof value === 'string' && value !== '' ? value : fallback;
};

// ECS runs NODE_ENV=production in every stage. Leave unspecified providers
// unregistered so synth can run offline and startup names the missing setting.
const provider = (read: ContextReader, key: string): string =>
  str(read, key, '').trim() || 'unconfigured';

const strList = (read: ContextReader, key: string): string[] => {
  const value = read(key);
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string' && value !== '') return value.split(',').map((v) => v.trim());
  return [];
};

export function loadConfig(read: ContextReader): InfraConfig {
  const stage = str(read, 'stage', 'dev');
  if (stage !== 'dev' && stage !== 'staging' && stage !== 'prod') {
    throw new Error(`context "stage" must be dev, staging or prod (got "${stage}")`);
  }
  const llmProvider = provider(read, 'llmProvider');
  if (llmProvider !== 'fake' && llmProvider !== 'anthropic' && llmProvider !== 'unconfigured') {
    throw new Error('context "llmProvider" must be fake or anthropic');
  }
  const emailDomain = str(read, 'emailDomain', 'example.com');
  const alertEmail = str(read, 'alertEmail', '');

  const config: InfraConfig = {
    stage,
    region: 'us-east-1',
    account: str(read, 'account', process.env['CDK_DEFAULT_ACCOUNT'] ?? '000000000000'),
    expertDomain: str(read, 'expertDomain', 'experts.example.com'),
    opsDomain: str(read, 'opsDomain', 'ops.example.com'),
    apiDomain: str(read, 'apiDomain', 'api-origin.example.com'),
    albCertificateArn: str(read, 'albCertificateArn', PLACEHOLDER_CERT_ARN),
    cloudfrontCertificateArn: str(read, 'cloudfrontCertificateArn', PLACEHOLDER_CERT_ARN),
    opsAllowedCidrs: strList(read, 'opsAllowedCidrs'),
    emailDomain,
    emailFrom: str(read, 'emailFrom', `noreply@${emailDomain}`),
    alertEmail: alertEmail === '' ? undefined : alertEmail,
    imageTag: str(read, 'imageTag', 'unset'),
    llmProvider,
    embeddingProvider: provider(read, 'embeddingProvider'),
    identityProvider: provider(read, 'identityProvider'),
    esignProvider: provider(read, 'esignProvider'),
    transcriptionProvider: provider(read, 'transcriptionProvider'),
  };
  assertDeployable(config);
  return config;
}

/** A prod stack with placeholder certs or example.com domains must not synth. */
function assertDeployable(config: InfraConfig): void {
  if (config.stage !== 'prod') return;
  const problems: string[] = [];
  if (config.albCertificateArn === PLACEHOLDER_CERT_ARN) problems.push('albCertificateArn');
  if (config.cloudfrontCertificateArn === PLACEHOLDER_CERT_ARN) {
    problems.push('cloudfrontCertificateArn');
  }
  for (const key of ['expertDomain', 'opsDomain', 'apiDomain', 'emailDomain'] as const) {
    if (config[key].endsWith('example.com')) problems.push(key);
  }
  if (problems.length > 0) {
    throw new Error(`stage=prod needs real values for context: ${problems.join(', ')}`);
  }
}

export const isProd = (config: InfraConfig): boolean => config.stage === 'prod';

/** Queue names: plain `aptura-jobs` in prod, stage-suffixed elsewhere. */
export const queueName = (config: InfraConfig, base: string): string =>
  isProd(config) ? `aptura-${base}` : `aptura-${config.stage}-${base}`;
