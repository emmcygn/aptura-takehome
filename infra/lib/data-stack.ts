import { Duration, RemovalPolicy, SecretValue, Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import { isProd, queueName, type InfraConfig } from './config.js';
import type { NetworkStack } from './network-stack.js';

export interface DataStackProps extends StackProps {
  config: InfraConfig;
  network: NetworkStack;
}

/** Key prefixes the application writes under. The task roles are scoped to these. */
export const FINAL_UPLOAD_PREFIXES = ['cv/', 'document/', 'video/'] as const;
export const STAGING_UPLOAD_PREFIXES = ['staging/cv/', 'staging/document/'] as const;
/**
 * Where the API writes the PDF of a signed contract (`FakeESign.resolve`, and
 * the `fake_pdf_artifacts` check). Without PutObject here, signing fails on AWS.
 */
export const SIGNED_CONTRACT_PREFIX = 'document/contracts/';
/** Everything the API task may PutObject: uploads, final copies and signed contracts. */
export const API_PUT_PREFIXES = [
  ...STAGING_UPLOAD_PREFIXES,
  'cv/final/',
  'document/final/',
  SIGNED_CONTRACT_PREFIX,
] as const;

export const MAX_RECEIVE_COUNT = 5;

/** Where the DocuSign and Stripe Identity adapters keep small status records (PROVIDER_STATE_PREFIX). */
export const PROVIDER_STATE_PREFIX = 'provider-state/';

/** `[env var, secret name under aptura/<stage>/]` for each selected sandbox provider. */
export function sandboxProviderSecretNames(
  config: Pick<InfraConfig, 'esignProvider' | 'identityProvider'>,
): [string, string][] {
  return [
    ...(config.esignProvider === 'docusign'
      ? ([
          ['DOCUSIGN_INTEGRATION_KEY', 'docusign-integration-key'],
          ['DOCUSIGN_USER_ID', 'docusign-user-id'],
          ['DOCUSIGN_ACCOUNT_ID', 'docusign-account-id'],
          ['DOCUSIGN_PRIVATE_KEY', 'docusign-private-key'],
          ['DOCUSIGN_HMAC_KEY', 'docusign-hmac-key'],
        ] as [string, string][])
      : []),
    ...(config.identityProvider === 'stripe_identity'
      ? ([
          ['STRIPE_SECRET_KEY', 'stripe-secret-key'],
          ['STRIPE_WEBHOOK_SECRET', 'stripe-webhook-secret'],
        ] as [string, string][])
      : []),
  ];
}

/** Postgres, the uploads bucket, the job queue, secrets, image repos and SES. */
export class DataStack extends Stack {
  readonly database: rds.DatabaseInstance;
  readonly uploadsBucket: s3.Bucket;
  readonly queue: sqs.Queue;
  readonly deadLetterQueue: sqs.Queue;

  readonly databaseUrlSecret: secretsmanager.Secret;
  readonly sessionSecret: secretsmanager.Secret;
  readonly seedPasswordSecret: secretsmanager.Secret;
  /** INTAKE_KEY_ENCRYPTION_KEY: 43 random base64 characters (32 bytes), for intake partner keys. */
  readonly intakeKeyEncryptionSecret: secretsmanager.Secret;
  readonly smtpUrlSecret: secretsmanager.Secret;
  /** JSON secret holding third-party keys, e.g. `ANTHROPIC_API_KEY`. */
  readonly providerKeysSecret: secretsmanager.Secret;
  /** `ANTHROPIC_API_KEY` for the demo's `CV_PARSING=claude`, when `cvParsing` is set. */
  readonly anthropicKeySecret: secretsmanager.Secret | undefined;
  /** `RESEND_API_KEY` for the demo's redirected email, when `emailRedirectTo` is set. */
  readonly resendKeySecret: secretsmanager.Secret | undefined;
  /**
   * DocuSign and Stripe Identity sandbox keys by env var, when `esignProvider=docusign`
   * or `identityProvider=stripe_identity` (docs/compliance.md). Each starts as the
   * placeholder, which the app treats as unset and so falls back to the fake.
   */
  readonly sandboxProviderSecrets: Record<string, secretsmanager.Secret> = {};
  /** Shared token CloudFront sends so the ALB only answers CloudFront. */
  readonly originVerifySecret: secretsmanager.Secret;

  readonly apiRepository: ecr.Repository;
  readonly workerRepository: ecr.Repository;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const { config, network } = props;
    const prod = isProd(config);
    const retain = prod ? RemovalPolicy.RETAIN : RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE;
    const prefix = `aptura/${config.stage}`;

    // ---- Postgres 16 (pgvector is enabled by `CREATE EXTENSION vector` in a migration)
    const parameterGroup = new rds.ParameterGroup(this, 'DbParameters', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      description: 'Aptura Postgres 16: TLS and operational logging',
      parameters: {
        'rds.force_ssl': '1',
        log_statement: 'none',
        log_min_error_statement: 'panic',
        log_min_messages: 'log',
        log_error_verbosity: 'terse',
        log_parameter_max_length: '0',
        log_parameter_max_length_on_error: '0',
        log_min_duration_statement: '-1',
        log_min_duration_sample: '-1',
        log_transaction_sample_rate: '0',
      },
    });

    this.database = new rds.DatabaseInstance(this, 'Database', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: prod
        ? ec2.InstanceType.of(ec2.InstanceClass.M7G, ec2.InstanceSize.LARGE)
        : ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MEDIUM),
      vpc: network.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [network.dbSecurityGroup],
      publiclyAccessible: false,
      databaseName: 'aptura',
      credentials: rds.Credentials.fromGeneratedSecret('aptura', {
        secretName: `${prefix}/db-credentials`,
        // Alphanumerics only, so the password can sit in a URL without escaping.
        excludeCharacters: ' %+~`#$&*()|[]{}:;<>?!\'/@"\\=^,.-_',
      }),
      parameterGroup,
      multiAz: prod,
      allocatedStorage: prod ? 100 : 20,
      maxAllocatedStorage: prod ? 500 : 100,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      backupRetention: Duration.days(7),
      preferredBackupWindow: '03:00-04:00',
      preferredMaintenanceWindow: 'sun:04:30-sun:05:30',
      copyTagsToSnapshot: true,
      deletionProtection: true,
      removalPolicy: prod ? RemovalPolicy.RETAIN : RemovalPolicy.SNAPSHOT,
      autoMinorVersionUpgrade: true,
      monitoringInterval: Duration.seconds(60),
      enablePerformanceInsights: false,
      cloudwatchLogsExports: ['postgresql'],
      cloudwatchLogsRetention: prod
        ? logs.RetentionDays.THREE_MONTHS
        : logs.RetentionDays.ONE_MONTH,
    });

    // ---- Secrets
    const dbSecret = this.database.secret;
    if (dbSecret === undefined) throw new Error('RDS generated credentials are required');
    // The exclusions above remove every punctuation character, and Secrets Manager
    // requires each included type by default, so it refused to generate a password.
    // Turning punctuation off as a type keeps the same alphabet and lets it generate.
    // `database.secret` is the attachment; the generated secret is the `Secret` child.
    const generated = this.database.node.findChild('Secret').node.defaultChild;
    (generated as secretsmanager.CfnSecret).addPropertyOverride(
      'GenerateSecretString.ExcludePunctuation',
      true,
    );
    this.databaseUrlSecret = new secretsmanager.Secret(this, 'DatabaseUrlSecret', {
      secretName: `${prefix}/database-url`,
      description: 'DATABASE_URL built from the RDS credentials secret',
      secretStringValue: SecretValue.unsafePlainText(
        [
          'postgres://aptura:',
          dbSecret.secretValueFromJson('password').unsafeUnwrap(),
          '@',
          this.database.dbInstanceEndpointAddress,
          ':',
          this.database.dbInstanceEndpointPort,
          '/aptura?sslmode=verify-full',
        ].join(''),
      ),
    });

    this.sessionSecret = new secretsmanager.Secret(this, 'SessionSecret', {
      secretName: `${prefix}/session-secret`,
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });
    this.seedPasswordSecret = new secretsmanager.Secret(this, 'SeedPasswordSecret', {
      secretName: `${prefix}/seed-password`,
      generateSecretString: { passwordLength: 24, excludePunctuation: true },
    });
    // Generated by Secrets Manager and never printed. 43 letters and digits are
    // valid unpadded base64 for 32 bytes (about 256 bits), which the api reads.
    this.intakeKeyEncryptionSecret = new secretsmanager.Secret(this, 'IntakeKeyEncryptionSecret', {
      secretName: `${prefix}/intake-key-encryption-key`,
      description: 'INTAKE_KEY_ENCRYPTION_KEY: encrypts intake partner keys at rest.',
      generateSecretString: { passwordLength: 43, excludePunctuation: true },
    });
    this.originVerifySecret = new secretsmanager.Secret(this, 'OriginVerifySecret', {
      secretName: `${prefix}/origin-verify`,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });
    // Created with a placeholder: SES SMTP credentials are derived outside
    // CloudFormation, so an operator overwrites this value once after deploy.
    this.smtpUrlSecret = new secretsmanager.Secret(this, 'SmtpUrlSecret', {
      secretName: `${prefix}/smtp-url`,
      description:
        'SMTP_URL, e.g. smtps://USER:PASS@email-smtp.<region>.amazonaws.com:465. Set after deploy.',
      secretStringValue: SecretValue.unsafePlainText(
        `smtps://REPLACE_ME:REPLACE_ME@email-smtp.${config.region}.amazonaws.com:465`,
      ),
    });
    this.providerKeysSecret = new secretsmanager.Secret(this, 'ProviderKeysSecret', {
      secretName: `${prefix}/provider-keys`,
      description: 'JSON of third-party keys. Set ANTHROPIC_API_KEY after deploy.',
      secretObjectValue: { ANTHROPIC_API_KEY: SecretValue.unsafePlainText('REPLACE_ME') },
    });
    // Demo keys, one secret each, created with the placeholder the app treats as
    // unset (SECRET_PLACEHOLDER in packages/config). Someone pastes the real value
    // in the console. The template value never changes, so a redeploy keeps it.
    const keySecret = (id: string, name: string, description: string) =>
      new secretsmanager.Secret(this, id, {
        secretName: `${prefix}/${name}`,
        description,
        secretStringValue: SecretValue.unsafePlainText('REPLACE_ME'),
      });
    if (config.cvParsing === 'claude') {
      this.anthropicKeySecret = keySecret(
        'AnthropicKeySecret',
        'anthropic-api-key',
        'ANTHROPIC_API_KEY for CV_PARSING=claude. REPLACE_ME = demo suggestions.',
      );
    }
    for (const [env, name] of sandboxProviderSecretNames(config)) {
      this.sandboxProviderSecrets[env] = keySecret(
        `SandboxKey-${name}`,
        name,
        `${env} for the ${env.startsWith('DOCUSIGN') ? 'DocuSign sandbox' : 'Stripe Identity (test mode only)'}. REPLACE_ME = the fake.`,
      );
    }
    if (config.emailRedirectTo !== undefined) {
      this.resendKeySecret = keySecret(
        'ResendKeySecret',
        'resend-api-key',
        'RESEND_API_KEY for EMAIL_TRANSPORT=resend. REPLACE_ME = no email is sent.',
      );
    }

    // ---- S3
    // S3 access log request URIs may include presigned query parameters.
    this.uploadsBucket = new s3.Bucket(this, 'UploadsBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      cors: [
        {
          // Browsers PUT straight to S3 using presigned URLs.
          allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedOrigins: [`https://${config.expertDomain}`, `https://${config.opsDomain}`],
          allowedHeaders: ['Content-Type', 'Content-Length'],
          exposedHeaders: ['ETag'],
          maxAge: 3000,
        },
      ],
      lifecycleRules: [
        {
          id: 'expire-staging-objects',
          prefix: 'staging/',
          expiration: Duration.days(2),
          noncurrentVersionExpiration: Duration.days(2),
          abortIncompleteMultipartUploadAfter: Duration.days(2),
        },
        {
          id: 'expire-staging-delete-markers',
          prefix: 'staging/',
          expiredObjectDeleteMarker: true,
        },
        {
          id: 'video-to-infrequent-access',
          prefix: 'video/',
          transitions: [
            { storageClass: s3.StorageClass.INFREQUENT_ACCESS, transitionAfter: Duration.days(30) },
          ],
        },
        {
          id: 'expire-old-versions',
          noncurrentVersionExpiration: Duration.days(90),
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
      ],
      removalPolicy: retain,
    });

    // ---- SQS
    this.deadLetterQueue = new sqs.Queue(this, 'JobsDeadLetterQueue', {
      queueName: queueName(config, 'jobs-dlq'),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    this.queue = new sqs.Queue(this, 'JobsQueue', {
      queueName: queueName(config, 'jobs'),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      visibilityTimeout: Duration.minutes(5),
      receiveMessageWaitTime: Duration.seconds(20),
      retentionPeriod: Duration.days(14),
      deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: MAX_RECEIVE_COUNT },
    });

    // ---- Image repositories (pushed to before the services stack deploys)
    const repository = (name: string): ecr.Repository =>
      new ecr.Repository(this, `${name}Repository`, {
        repositoryName: `aptura-${config.stage}/${name.toLowerCase()}`,
        imageScanOnPush: true,
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        encryption: ecr.RepositoryEncryption.AES_256,
        lifecycleRules: [{ maxImageCount: 30 }],
        removalPolicy: retain,
      });
    this.apiRepository = repository('Api');
    this.workerRepository = repository('Worker');

    // ---- SES: domain identity (DKIM records are stack outputs to publish in DNS)
    const configurationSet = new ses.ConfigurationSet(this, 'EmailConfigurationSet', {
      tlsPolicy: ses.ConfigurationSetTlsPolicy.REQUIRE,
      reputationMetrics: true,
    });
    new ses.EmailIdentity(this, 'EmailIdentity', {
      identity: ses.Identity.domain(config.emailDomain),
      configurationSet,
    });
  }
}
