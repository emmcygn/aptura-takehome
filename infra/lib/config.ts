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
  /**
   * `allow-list` (the default): only `opsAllowedCidrs` reach ops. `open`: every
   * address, behind the expert site's rate limit and managed rules. Never in prod.
   */
  opsAccess: 'allow-list' | 'open';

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

  /** Minimum (and starting) api task count. 0 lets a first deploy migrate before any task starts. */
  apiMinTasks: number;
  /** Minimum (and starting) worker task count. */
  workerMinTasks: number;
  /**
   * `DEMO_DEPLOYMENT_ID` for a short-lived non-prod stack running the built-in
   * fakes and the made-up seed (packages/config/src/demo.ts). Refused in prod.
   */
  demoDeploymentId: string | undefined;
  /**
   * Demo only. `claude` sets `CV_PARSING=claude` and injects `ANTHROPIC_API_KEY`
   * from its own secret, created with a placeholder that someone overwrites.
   */
  cvParsing: 'claude' | undefined;
  /**
   * Demo only. Turns on `EMAIL_TRANSPORT=resend` with `RESEND_API_KEY` from its own
   * secret, and sends every email to this one address instead.
   */
  emailRedirectTo: string | undefined;
  /** Sender while Resend is on. Resend's shared sender works without a verified domain. */
  resendFrom: string;
  /**
   * `claude` turns on the quality module's Claude assessor
   * (`QUALITY_ASSESSOR=claude`) with the key in the plain-text secret
   * `aptura/<stage>/anthropic-api-key`, made by hand. Refused in prod.
   */
  qualityAssessor: 'fake' | 'claude';
  /**
   * `OUTREACH_SEQUENCES` for the api and worker: outreach sequences and the email template
   * builder (docs/outbound.md). Context `outreachSequences=on` turns it on; `off` otherwise.
   */
  outreachSequences: 'on' | 'off';
}

/** Resend's shared test sender: it only delivers to the account owner's address. */
export const RESEND_TEST_FROM = 'Aptura demo <onboarding@resend.dev>';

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

const count = (read: ContextReader, key: string, fallback: number): number => {
  const value = read(key);
  if (value === undefined || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10) {
    throw new Error(`context "${key}" must be a whole number from 0 to 10`);
  }
  return parsed;
};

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
  const demoDeploymentId = str(read, 'demoDeploymentId', '');
  const opsAccess = str(read, 'opsAccess', 'allow-list').trim();
  if (opsAccess !== 'allow-list' && opsAccess !== 'open') {
    throw new Error('context "opsAccess" must be allow-list or open');
  }
  const cvParsing = str(read, 'cvParsing', '').trim();
  if (cvParsing !== '' && cvParsing !== 'claude') {
    throw new Error('context "cvParsing" must be claude or unset');
  }
  const emailRedirectTo = str(read, 'emailRedirectTo', '').trim();
  if (emailRedirectTo !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRedirectTo)) {
    throw new Error('context "emailRedirectTo" must be one email address');
  }
  const qualityAssessor = str(read, 'qualityAssessor', 'fake');
  if (qualityAssessor !== 'fake' && qualityAssessor !== 'claude') {
    throw new Error('context "qualityAssessor" must be fake or claude');
  }
  const outreachSequences = str(read, 'outreachSequences', 'off');
  if (outreachSequences !== 'on' && outreachSequences !== 'off') {
    throw new Error('context "outreachSequences" must be on or off');
  }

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
    opsAccess,
    emailDomain,
    emailFrom: str(read, 'emailFrom', `noreply@${emailDomain}`),
    alertEmail: alertEmail === '' ? undefined : alertEmail,
    imageTag: str(read, 'imageTag', 'unset'),
    llmProvider,
    embeddingProvider: provider(read, 'embeddingProvider'),
    identityProvider: provider(read, 'identityProvider'),
    esignProvider: provider(read, 'esignProvider'),
    transcriptionProvider: provider(read, 'transcriptionProvider'),
    apiMinTasks: count(read, 'apiMinTasks', stage === 'prod' ? 2 : 1),
    workerMinTasks: count(read, 'workerMinTasks', 1),
    demoDeploymentId: demoDeploymentId === '' ? undefined : demoDeploymentId,
    cvParsing: cvParsing === '' ? undefined : 'claude',
    emailRedirectTo: emailRedirectTo === '' ? undefined : emailRedirectTo,
    resendFrom: str(read, 'resendFrom', RESEND_TEST_FROM),
    qualityAssessor,
    outreachSequences,
  };
  if (
    (config.cvParsing !== undefined || config.emailRedirectTo !== undefined) &&
    config.demoDeploymentId === undefined
  ) {
    throw new Error('contexts "cvParsing" and "emailRedirectTo" need "demoDeploymentId"');
  }
  assertDeployable(config);
  return config;
}

/** A prod stack with placeholder certs or example.com domains must not synth. */
function assertDeployable(config: InfraConfig): void {
  if (config.stage !== 'prod') return;
  if (config.demoDeploymentId !== undefined) {
    throw new Error('stage=prod never runs the demo: remove context "demoDeploymentId"');
  }
  if (config.opsAccess === 'open') {
    throw new Error('stage=prod keeps the ops allow-list: remove context "opsAccess"');
  }
  if (config.esignProvider === 'docusign' || config.identityProvider === 'stripe_identity') {
    throw new Error(
      'stage=prod has no sandbox providers: DocuSign and Stripe Identity here are sandbox-only (docs/compliance.md)',
    );
  }
  if (config.qualityAssessor === 'claude') {
    throw new Error(
      'stage=prod keeps the fake quality assessor until the data review: remove context "qualityAssessor"',
    );
  }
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
