import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { App } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { createDeps } from '../../apps/api/src/deps.js';
import { loadEnv } from '../../packages/config/src/index.js';
import { registerProviderStandIns } from '../../apps/api/src/testing/provider-stand-ins.js';
import { registerAdapter } from '../../packages/ports/src/index.js';
import { createInfra, type InfraStacks } from '../lib/infra.js';
import { loadConfig, PLACEHOLDER_CERT_ARN, type InfraConfig } from '../lib/config.js';

const REAL_CERT =
  'arn:aws:acm:us-east-1:111111111111:certificate/11111111-1111-1111-1111-111111111111';

function configFor(context: Record<string, unknown>): InfraConfig {
  return loadConfig((key) => context[key]);
}

interface Synthed {
  stacks: InfraStacks;
  network: Template;
  data: Template;
  services: Template;
  web: Template;
}

function synth(context: Record<string, unknown>): Synthed {
  const app = new App();
  const stacks = createInfra(app, configFor(context));
  return {
    stacks,
    network: Template.fromStack(stacks.network),
    data: Template.fromStack(stacks.data),
    services: Template.fromStack(stacks.services),
    web: Template.fromStack(stacks.web),
  };
}

const prodContext = {
  stage: 'prod',
  expertDomain: 'experts.aptura.test',
  opsDomain: 'ops.aptura.test',
  apiDomain: 'api-origin.aptura.test',
  emailDomain: 'aptura.test',
  albCertificateArn: REAL_CERT,
  cloudfrontCertificateArn: REAL_CERT,
  opsAllowedCidrs: ['198.51.100.0/24'],
};

const hostedProviders = [
  ['llmProvider', 'LLM_PROVIDER', 'anthropic'],
  ['embeddingProvider', 'EMBEDDING_PROVIDER', 'infra-test'],
  ['identityProvider', 'IDENTITY_PROVIDER', 'infra-test'],
  ['esignProvider', 'ESIGN_PROVIDER', 'infra-test'],
  ['transcriptionProvider', 'TRANSCRIPTION_PROVIDER', 'infra-test'],
] as const;

registerProviderStandIns('infra-test');
const unexpected = (): Promise<never> => Promise.reject(new Error('Unexpected provider call'));
registerAdapter('llm', 'anthropic', () => ({ generateObject: unexpected }), {
  productionApproved: true,
});
describe.each([undefined, '', '  '] as const)('provider context %j', (missing) => {
  it.each(hostedProviders)('fails startup for %s in both containers', (key, setting) => {
    const providers = Object.fromEntries(hostedProviders.map(([key, , value]) => [key, value]));
    const { services } = synth({ ...prodContext, ...providers, [key]: missing });
    const containers = Object.values(services.findResources('AWS::ECS::TaskDefinition')).flatMap(
      (resource) => asJson(resource['Properties'])['ContainerDefinitions'] as Json[],
    );
    for (const name of ['api', 'worker'] as const) {
      const container = containers.find((item) => item['Name'] === name);
      expect(container).toBeDefined();
      const environment = Object.fromEntries(
        (container?.['Environment'] as Json[]).map((entry) => [entry['Name'], entry['Value']]),
      );
      expect(environment['NODE_ENV']).toBe('production');
      // Supply stand-ins for CloudFormation tokens and injected secrets.
      const env = loadEnv({
        ...environment,
        S3_BUCKET: 'infra-test-bucket',
        SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/000000000000/infra-test',
        DATABASE_URL: 'postgres://test:test@database.test/test',
        SMTP_URL: 'smtp://smtp.test:25',
        SESSION_SECRET: 'infra test secret at least 32 characters',
        SEED_PASSWORD: 'infra test password',
        ANTHROPIC_API_KEY: 'infra-test-key',
      });
      expect(() => createDeps(name, env)).toThrow(`${setting} must select a registered adapter.`);
      expect(environment[setting]).toBe('unconfigured');
    }
  });
});

type Json = Record<string, unknown>;

const asJson = (value: unknown): Json => value as Json;

/** Statements of every IAM policy attached to a role whose logical id contains `needle`. */
function statementsForRole(template: Template, needle: string): Json[] {
  const policies = template.findResources('AWS::IAM::Policy');
  const statements: Json[] = [];
  for (const policy of Object.values(policies)) {
    const roles = asJson(policy['Properties'])['Roles'] as Json[];
    if (!roles.some((role) => String(asJson(role)['Ref']).includes(needle))) continue;
    const document = asJson(asJson(asJson(policy['Properties'])['PolicyDocument']));
    statements.push(...(document['Statement'] as Json[]));
  }
  return statements;
}

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

describe('infrastructure (dev defaults)', () => {
  let dev: Synthed;
  let all: Template[];

  beforeAll(() => {
    dev = synth({ opsAllowedCidrs: ['198.51.100.0/24'] });
    all = [dev.network, dev.data, dev.services, dev.web];
  });

  it('synthesizes without error annotations (no lookups, so no credentials needed)', () => {
    for (const stack of Object.values(dev.stacks)) {
      const errors = Annotations.fromStack(stack).findError('*', Match.anyValue());
      expect(errors.map((e) => e.entry.data)).toEqual([]);
    }
  });

  describe('S3', () => {
    it('blocks all public access on every bucket', () => {
      let buckets = 0;
      for (const template of all) {
        const found = template.findResources('AWS::S3::Bucket');
        for (const bucket of Object.values(found)) {
          buckets += 1;
          expect(asJson(bucket['Properties'])['PublicAccessBlockConfiguration']).toEqual({
            BlockPublicAcls: true,
            BlockPublicPolicy: true,
            IgnorePublicAcls: true,
            RestrictPublicBuckets: true,
          });
          expect(asJson(bucket['Properties'])['BucketEncryption']).toBeDefined();
        }
      }
      // Uploads (data), expert and ops (web).
      expect(buckets).toBe(3);
    });

    it('denies non-TLS requests on every bucket', () => {
      for (const template of all) {
        const buckets = Object.keys(template.findResources('AWS::S3::Bucket'));
        const policies = Object.values(template.findResources('AWS::S3::BucketPolicy'));
        for (const id of buckets) {
          const policy = policies.find(
            (p) => asJson(asJson(p['Properties'])['Bucket'])['Ref'] === id,
          );
          expect(policy, `bucket ${id} has a bucket policy`).toBeDefined();
          const statements = asJson(asJson(asJson(policy)['Properties'])['PolicyDocument'])[
            'Statement'
          ] as Json[];
          const enforcesSsl = statements.some(
            (s) =>
              s['Effect'] === 'Deny' &&
              JSON.stringify(s['Condition']) ===
                JSON.stringify({ Bool: { 'aws:SecureTransport': 'false' } }),
          );
          expect(enforcesSsl, `bucket ${id} denies insecure transport`).toBe(true);
        }
      }
    });

    it('versions the uploads bucket and moves video/ to infrequent access after 30 days', () => {
      dev.data.hasResourceProperties('AWS::S3::Bucket', {
        VersioningConfiguration: { Status: 'Enabled' },
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            Match.objectLike({
              Prefix: 'video/',
              Status: 'Enabled',
              Transitions: [{ StorageClass: 'STANDARD_IA', TransitionInDays: 30 }],
            }),
          ]),
        },
      });
    });

    it('expires only staging current objects, versions, markers and incomplete uploads', () => {
      dev.data.hasResourceProperties('AWS::S3::Bucket', {
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            {
              Id: 'expire-staging-objects',
              Prefix: 'staging/',
              Status: 'Enabled',
              ExpirationInDays: 2,
              NoncurrentVersionExpiration: { NoncurrentDays: 2 },
              AbortIncompleteMultipartUpload: { DaysAfterInitiation: 2 },
            },
            {
              Id: 'expire-staging-delete-markers',
              Prefix: 'staging/',
              Status: 'Enabled',
              ExpiredObjectDeleteMarker: true,
            },
          ]),
        },
      });
    });

    it('allows browser PUT uploads from both front-end origins only', () => {
      dev.data.hasResourceProperties('AWS::S3::Bucket', {
        CorsConfiguration: {
          CorsRules: [
            Match.objectLike({
              AllowedMethods: Match.arrayWith(['PUT', 'GET']),
              AllowedOrigins: ['https://experts.example.com', 'https://ops.example.com'],
              AllowedHeaders: ['Content-Type', 'Content-Length'],
              ExposedHeaders: ['ETag'],
            }),
          ],
        },
      });
    });
  });

  describe('RDS', () => {
    it('is private, encrypted, backed up, deletion protected and single-AZ in dev', () => {
      dev.data.hasResourceProperties('AWS::RDS::DBInstance', {
        Engine: 'postgres',
        EngineVersion: Match.stringLikeRegexp('^16'),
        PubliclyAccessible: false,
        StorageEncrypted: true,
        DeletionProtection: true,
        BackupRetentionPeriod: 7,
        MultiAZ: false,
      });
    });

    it('sits in isolated subnets only', () => {
      const groups = Object.values(dev.data.findResources('AWS::RDS::DBSubnetGroup'));
      expect(groups).toHaveLength(1);
      const subnetIds = asJson(groups[0]?.['Properties'])['SubnetIds'] as Json[];
      expect(subnetIds).toHaveLength(2);
      for (const subnet of subnetIds) {
        expect(JSON.stringify(subnet)).toContain('Isolated');
      }
    });

    it('is reachable on 5432 from the api and worker security groups and nothing else', () => {
      const ingress = Object.values(dev.network.findResources('AWS::EC2::SecurityGroupIngress'));
      const dbRules = ingress.filter((rule) =>
        JSON.stringify(asJson(rule['Properties'])['GroupId']).includes('DbSecurityGroup'),
      );
      const sources = dbRules.map((rule) =>
        JSON.stringify(asJson(rule['Properties'])['SourceSecurityGroupId']),
      );
      expect(sources).toHaveLength(2);
      expect(sources.some((s) => s.includes('ApiSecurityGroup'))).toBe(true);
      expect(sources.some((s) => s.includes('WorkerSecurityGroup'))).toBe(true);
      for (const rule of dbRules) {
        expect(asJson(rule['Properties'])['FromPort']).toBe(5432);
        expect(asJson(rule['Properties'])['CidrIp']).toBeUndefined();
      }
      const inline = Object.entries(dev.network.findResources('AWS::EC2::SecurityGroup')).filter(
        ([id]) => id.includes('DbSecurityGroup'),
      );
      for (const [, group] of inline) {
        expect(asJson(group['Properties'])['SecurityGroupIngress']).toBeUndefined();
      }
    });
  });

  describe('SQS', () => {
    it('routes the jobs queue to its DLQ after 5 receives and encrypts both', () => {
      dev.data.hasResourceProperties('AWS::SQS::Queue', {
        QueueName: 'aptura-dev-jobs',
        SqsManagedSseEnabled: true,
        RedrivePolicy: { maxReceiveCount: 5, deadLetterTargetArn: Match.anyValue() },
      });
      dev.data.hasResourceProperties('AWS::SQS::Queue', {
        QueueName: 'aptura-dev-jobs-dlq',
        SqsManagedSseEnabled: true,
      });
    });

    it('uses the unsuffixed names in prod', () => {
      const prod = synth(prodContext);
      prod.data.hasResourceProperties('AWS::SQS::Queue', { QueueName: 'aptura-jobs' });
      prod.data.hasResourceProperties('AWS::SQS::Queue', { QueueName: 'aptura-jobs-dlq' });
    });
  });

  describe('ECS', () => {
    it('runs api and worker in private subnets with circuit-breaker rollback', () => {
      const services = Object.values(dev.services.findResources('AWS::ECS::Service'));
      expect(services).toHaveLength(2);
      for (const service of services) {
        const props = asJson(service['Properties']);
        expect(props['LaunchType']).toBe('FARGATE');
        expect(
          asJson(asJson(props['NetworkConfiguration'])['AwsvpcConfiguration'])['AssignPublicIp'],
        ).toBe('DISABLED');
        expect(asJson(props['DeploymentConfiguration'])['DeploymentCircuitBreaker']).toEqual({
          Enable: true,
          Rollback: true,
        });
      }
    });

    it('turns on container insights', () => {
      dev.services.hasResourceProperties('AWS::ECS::Cluster', {
        ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }],
      });
    });

    it('sets an explicit retention on every log group', () => {
      for (const template of [dev.network, dev.data, dev.services]) {
        for (const group of Object.values(template.findResources('AWS::Logs::LogGroup'))) {
          expect(asJson(group['Properties'])['RetentionInDays']).toBeTypeOf('number');
        }
      }
    });

    it('scales the api on CPU and the worker on queue depth', () => {
      dev.services.hasResourceProperties('AWS::ApplicationAutoScaling::ScalingPolicy', {
        PolicyType: 'TargetTrackingScaling',
        TargetTrackingScalingPolicyConfiguration: Match.objectLike({
          PredefinedMetricSpecification: {
            PredefinedMetricType: 'ECSServiceAverageCPUUtilization',
          },
        }),
      });
      dev.services.hasResourceProperties('AWS::ApplicationAutoScaling::ScalingPolicy', {
        PolicyType: 'StepScaling',
      });
      const stepAlarms = Object.values(dev.services.findResources('AWS::CloudWatch::Alarm')).filter(
        (alarm) =>
          asJson(alarm['Properties'])['MetricName'] === 'ApproximateNumberOfMessagesVisible' &&
          (asJson(alarm['Properties'])['AlarmActions'] as unknown[] | undefined)?.some((action) =>
            JSON.stringify(action).includes('WorkerServiceTaskCountTargetQueueDepth'),
          ),
      );
      expect(stepAlarms.length).toBeGreaterThan(0);
    });
  });

  describe('task roles', () => {
    for (const [service, needle] of [
      ['api', 'ApiTaskDefTaskRole'],
      ['worker', 'WorkerTaskDefTaskRole'],
    ] as const) {
      it(`${service} role is limited to the S3 prefixes and the one queue`, () => {
        const statements = statementsForRole(dev.services, needle);
        expect(statements.length).toBeGreaterThan(0);

        const s3 = statements.filter((s) =>
          asArray(s['Action']).some((a) => String(a).startsWith('s3:')),
        );
        const sqs = statements.filter((s) =>
          asArray(s['Action']).some((a) => String(a).startsWith('sqs:')),
        );
        expect(s3.length + sqs.length).toBe(statements.length);
        expect(s3.length).toBeGreaterThan(0);
        expect(sqs.length).toBeGreaterThan(0);

        for (const statement of statements) {
          expect(statement['Effect']).toBe('Allow');
          for (const action of asArray(statement['Action'])) {
            expect(String(action)).not.toMatch(/\*$/);
          }
          expect(JSON.stringify(statement['Resource'])).not.toBe('"*"');
        }
        const list = s3.filter((statement) =>
          asArray(statement['Action']).includes('s3:ListBucket'),
        );
        expect(list).toEqual([
          {
            Action: 's3:ListBucket',
            Effect: 'Allow',
            Resource: { 'Fn::ImportValue': expect.stringMatching(/Uploads/) },
            Condition: {
              StringLike: {
                's3:prefix':
                  service === 'api'
                    ? ['staging/cv/*', 'staging/document/*']
                    : ['cv/*', 'document/*', 'video/*', 'staging/cv/*', 'staging/document/*'],
              },
              NumericEquals: { 's3:max-keys': 1 },
            },
          },
        ]);
        const grants = (actions: string | string[], prefixes: string[]) => ({
          Action: actions,
          Effect: 'Allow',
          Resource: prefixes.map((prefix) => ({
            'Fn::Join': [
              '',
              [{ 'Fn::ImportValue': expect.stringMatching(/Uploads/) }, '/' + prefix],
            ],
          })),
        });
        const read = ['cv/*', 'document/*', 'video/*', 'staging/cv/*', 'staging/document/*'];
        expect(s3.filter((statement) => !list.includes(statement))).toEqual(
          service === 'api'
            ? [
                grants('s3:GetObject', [...read, 'contracts/*']),
                grants('s3:PutObject', [
                  'staging/cv/*',
                  'staging/document/*',
                  'cv/final/*',
                  'document/final/*',
                  // Swarm B1: signing a contract wrote here and got AccessDenied.
                  'document/contracts/*',
                ]),
              ]
            : [grants(['s3:GetObject', 's3:DeleteObject'], read)],
        );
        const queueActions = sqs.flatMap((statement) => asArray(statement['Action'])).sort();
        expect(queueActions).toEqual(
          service === 'api'
            ? ['sqs:GetQueueAttributes']
            : ['sqs:DeleteMessage', 'sqs:ReceiveMessage', 'sqs:SendMessage'],
        );
        for (const statement of sqs) {
          expect(asArray(statement['Resource'])).toHaveLength(1);
          expect(JSON.stringify(statement['Resource'])).not.toContain('dlq');
        }
      });
    }
  });

  describe('load balancer', () => {
    it('terminates TLS with the ACM cert and redirects HTTP', () => {
      dev.services.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
        Port: 443,
        Protocol: 'HTTPS',
        Certificates: [{ CertificateArn: PLACEHOLDER_CERT_ARN }],
        SslPolicy: Match.stringLikeRegexp('TLS'),
        DefaultActions: [Match.objectLike({ Type: 'fixed-response' })],
      });
      dev.services.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
        Port: 80,
        Protocol: 'HTTP',
        DefaultActions: [
          Match.objectLike({
            Type: 'redirect',
            RedirectConfig: Match.objectLike({ Protocol: 'HTTPS', StatusCode: 'HTTP_301' }),
          }),
        ],
      });
      dev.services.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
        Scheme: 'internet-facing',
        LoadBalancerAttributes: Match.arrayWith([
          { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
        ]),
      });
    });

    it('uses process liveness for target health', () => {
      dev.services.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
        Port: 4000,
        HealthCheckPath: '/healthz',
        TargetType: 'ip',
      });
    });
  });

  describe('alarms', () => {
    it('alarms when anything lands in the DLQ', () => {
      dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: 'AWS/SQS',
        MetricName: 'ApproximateNumberOfMessagesVisible',
        Dimensions: [{ Name: 'QueueName', Value: Match.anyValue() }],
        ComparisonOperator: 'GreaterThanThreshold',
        Threshold: 0,
        AlarmActions: Match.anyValue(),
      });
      const dlqAlarm = Object.values(dev.services.findResources('AWS::CloudWatch::Alarm')).find(
        (alarm) =>
          JSON.stringify(asJson(alarm['Properties'])['Dimensions'] ?? '').includes('DeadLetter'),
      );
      expect(dlqAlarm).toBeDefined();
    });

    it('alarms on API 5xx rate and database CPU', () => {
      dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: 'aptura-dev-api-5xx-rate',
        Metrics: Match.anyValue(),
      });
      dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: 'AWS/RDS',
        MetricName: 'CPUUtilization',
        Threshold: 80,
      });
    });

    it('monitors readiness independently of health and queue recovery windows', () => {
      dev.services.hasResourceProperties('AWS::Logs::MetricFilter', {
        FilterPattern: '{ $.msg = "database readiness failed" }',
      });
      for (const suffix of [
        'database-readiness',
        'queue-age-source',
        'queue-age-dlq',
        'oldest-unsent-outbox',
        'quarantined-outbox',
        'queue-io-failure',
      ]) {
        dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
          AlarmName: `aptura-dev-${suffix}`,
          AlarmActions: Match.anyValue(),
        });
      }
      dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: 'aptura-dev-outbox-monitor-missing',
        TreatMissingData: 'breaching',
        DatapointsToAlarm: 3,
        Threshold: 1,
      });
      dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: 'aptura-dev-quarantined-outbox',
        MetricName: 'QuarantinedOutbox',
        Statistic: 'Maximum',
        Threshold: 0,
      });
      dev.services.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            Name: 'worker',
            HealthCheck: Match.objectLike({
              Command: ['CMD-SHELL', Match.stringLikeRegexp('/tmp/aptura-worker-heartbeat')],
              Retries: 2,
            }),
          }),
        ]),
      });
      dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: 'aptura-dev-expired-sent-outbox',
        Threshold: 0,
        TreatMissingData: 'missing',
      });
      for (const queueName of ['aptura-dev-jobs', 'aptura-dev-jobs-dlq']) {
        dev.data.hasResourceProperties('AWS::SQS::Queue', {
          QueueName: queueName,
          MessageRetentionPeriod: 1_209_600,
        });
      }
      dev.services.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            Name: 'api',
            HealthCheck: Match.objectLike({
              Command: ['CMD-SHELL', Match.stringLikeRegexp('/healthz')],
              StartPeriod: 90,
            }),
          }),
          Match.objectLike({
            Name: 'readiness',
            Essential: false,
            DependsOn: [{ ContainerName: 'api', Condition: 'HEALTHY' }],
            Command: ['node', '-e', Match.stringLikeRegexp('/readyz')],
          }),
        ]),
      });
    });

    it('sets an explicit unusable hosted default for both onboarding providers', () => {
      for (const name of ['api', 'worker']) {
        dev.services.hasResourceProperties('AWS::ECS::TaskDefinition', {
          ContainerDefinitions: Match.arrayWith([
            Match.objectLike({
              Name: name,
              Environment: Match.arrayWith([
                { Name: 'NODE_ENV', Value: 'production' },
                { Name: 'IDENTITY_PROVIDER', Value: 'unconfigured' },
                { Name: 'ESIGN_PROVIDER', Value: 'unconfigured' },
              ]),
            }),
          ]),
        });
      }
      const chosen = configFor({ identityProvider: 'real-id', esignProvider: 'real-sign' });
      expect([chosen.identityProvider, chosen.esignProvider]).toEqual(['real-id', 'real-sign']);
    });

    it('suppresses sampled requests, query data and upload access logging', () => {
      for (const item of Object.values(dev.web.findResources('AWS::WAFv2::WebACL'))) {
        const properties = asJson(item['Properties']);
        expect(asJson(properties['VisibilityConfig'])['SampledRequestsEnabled']).toBe(false);
        for (const rule of properties['Rules'] as Json[]) {
          expect(asJson(rule['VisibilityConfig'])['SampledRequestsEnabled']).toBe(false);
        }
      }
      dev.data.hasResourceProperties('AWS::RDS::DBParameterGroup', {
        Parameters: Match.objectLike({
          log_error_verbosity: 'terse',
          log_min_error_statement: 'panic',
          log_min_messages: 'log',
          log_parameter_max_length: '0',
          log_parameter_max_length_on_error: '0',
          log_statement: 'none',
        }),
      });
      dev.data.hasResourceProperties('AWS::S3::Bucket', {
        VersioningConfiguration: { Status: 'Enabled' },
        LoggingConfiguration: Match.absent(),
      });
    });

    it('delivers alarms through an encrypted topic', () => {
      dev.services.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: Match.anyValue() });
    });
  });

  function distributionConfig(site: 'expert' | 'ops'): Json {
    const domain = site === 'expert' ? 'experts.example.com' : 'ops.example.com';
    const configs = Object.values(dev.web.findResources('AWS::CloudFront::Distribution')).map(
      (resource) => asJson(asJson(resource['Properties'])['DistributionConfig']),
    );
    const config = configs.find((item) => (item['Aliases'] as string[]).includes(domain));
    expect(config).toBeDefined();
    return asJson(config);
  }

  function webAclArn(site: 'expert' | 'ops'): Json {
    const acl = Object.entries(dev.web.findResources('AWS::WAFv2::WebACL')).find(
      ([, resource]) => asJson(resource['Properties'])['Name'] === `aptura-dev-${site}`,
    );
    expect(acl).toBeDefined();
    return { 'Fn::GetAtt': [acl?.[0], 'Arn'] };
  }

  describe('CloudFront', () => {
    it('serves /api/* from the ALB on both distributions, over TLS 1.2+', () => {
      const distributions = Object.values(dev.web.findResources('AWS::CloudFront::Distribution'));
      expect(distributions).toHaveLength(2);
      for (const distribution of distributions) {
        const config = asJson(asJson(distribution['Properties'])['DistributionConfig']);
        const behaviors = config['CacheBehaviors'] as Json[];
        expect(behaviors[0]).toMatchObject({
          PathPattern: '/api/*',
          ViewerProtocolPolicy: 'redirect-to-https',
          AllowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
          CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
          OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
          ResponseHeadersPolicyId: '67f7725c-6f97-4210-82d7-5512b31e9d03',
        });
        expect(behaviors[0]?.['FunctionAssociations']).toBeUndefined();
        expect(asJson(config['ViewerCertificate'])['MinimumProtocolVersion']).toBe('TLSv1.2_2021');
        const origins = config['Origins'] as Json[];
        const apiOrigin = origins.find(
          (origin) => origin['DomainName'] === 'api-origin.example.com',
        );
        expect(apiOrigin).toBeDefined();
        expect(behaviors[0]?.['TargetOriginId']).toBe(apiOrigin?.['Id']);
        expect(asJson(apiOrigin?.['CustomOriginConfig'])['OriginProtocolPolicy']).toBe(
          'https-only',
        );
        expect(JSON.stringify(apiOrigin?.['OriginCustomHeaders'])).toContain('X-Origin-Verify');
      }
    });

    it('puts the ops distribution behind an IP allow-list WAF that blocks by default', () => {
      dev.web.hasResourceProperties('AWS::WAFv2::WebACL', {
        Scope: 'CLOUDFRONT',
        DefaultAction: { Block: {} },
        Rules: [Match.objectLike({ Action: { Allow: {} } })],
      });
      dev.web.hasResourceProperties('AWS::WAFv2::IPSet', {
        Scope: 'CLOUDFRONT',
        Addresses: ['198.51.100.0/24'],
      });
      expect(distributionConfig('ops')['WebACLId']).toEqual(webAclArn('ops'));
    });

    it('leaves distribution-wide error responses unset on both sites', () => {
      for (const distribution of Object.values(
        dev.web.findResources('AWS::CloudFront::Distribution'),
      )) {
        const config = asJson(asJson(distribution['Properties'])['DistributionConfig']);
        expect(config['CustomErrorResponses']).toBeUndefined();
      }
    });

    it.each(['expert', 'ops'] as const)(
      'uses separate cache behaviors for %s pages and assets',
      (site) => {
        const config = distributionConfig(site);
        const pages = asJson(config['DefaultCacheBehavior']);
        const securityHeaders = '67f7725c-6f97-4210-82d7-5512b31e9d03';
        expect(pages).toMatchObject({
          CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
          ResponseHeadersPolicyId: securityHeaders,
        });
        expect(pages['FunctionAssociations']).toMatchObject([{ EventType: 'viewer-request' }]);
        const origin = (config['Origins'] as Json[]).find(
          (item) => item['Id'] === pages['TargetOriginId'],
        );
        expect(origin?.['OriginAccessControlId']).toBeDefined();
        const [bucketId] = asJson(origin?.['DomainName'])['Fn::GetAtt'] as string[];
        const policy = Object.values(dev.web.findResources('AWS::S3::BucketPolicy'))
          .map((item) => asJson(item['Properties']))
          .find((item) => asJson(item['Bucket'])['Ref'] === bucketId);
        expect(policy).toBeDefined();
        const statements = asJson(policy?.['PolicyDocument'])['Statement'] as Json[];
        const allows = statements.filter((statement) => statement['Effect'] === 'Allow');
        expect(allows.flatMap((statement) => asArray(statement['Action']))).toEqual([
          's3:GetObject',
        ]);

        const behaviors = config['CacheBehaviors'] as Json[];
        expect(behaviors.map((behavior) => behavior['PathPattern'])).toEqual([
          '/api/*',
          '/assets/*',
        ]);
        const assets = asJson(behaviors[1]);
        expect(assets).toMatchObject({
          TargetOriginId: pages['TargetOriginId'],
          ViewerProtocolPolicy: 'redirect-to-https',
          ResponseHeadersPolicyId: securityHeaders,
          Compress: true,
        });
        expect(assets['FunctionAssociations']).toBeUndefined();
        const cachePolicies = dev.web.findResources('AWS::CloudFront::CachePolicy');
        const assetPolicy = cachePolicies[String(asJson(assets['CachePolicyId'])['Ref'])];
        expect(asJson(assetPolicy?.['Properties'])['CachePolicyConfig']).toMatchObject({
          MinTTL: 0,
          DefaultTTL: 0,
          MaxTTL: 31_536_000,
        });
      },
    );

    it('preserves the current web objects without a release or lifecycle deletion', () => {
      const buckets = Object.values(dev.web.findResources('AWS::S3::Bucket'));
      expect(buckets).toHaveLength(2);
      for (const bucket of buckets) {
        expect(asJson(bucket['Properties'])['LifecycleConfiguration']).toEqual({
          Rules: [{ NoncurrentVersionExpiration: { NoncurrentDays: 30 }, Status: 'Enabled' }],
        });
      }
      dev.web.resourceCountIs('Custom::CDKBucketDeployment', 0);
      dev.web.resourceCountIs('Custom::S3AutoDeleteObjects', 0);
    });

    it.each([
      [
        'expert',
        [
          '/sign-up',
          '/applications',
          '/profile/',
          '/fake/identity/ref.1',
          '/fake/sign/a%20b.%C3%A9',
          '/applicants',
          '/search',
          '/fake/identity',
          '/fake/sign/ref/extra',
        ],
      ],
      [
        'ops',
        [
          '/applicants',
          '/assessments',
          '/experts',
          '/search',
          '/applicants/person.1',
          '/applicants/a%20b/review/',
          '/sign-up',
          '/profile',
          '/fake/sign/ref',
          '/applicants/person/extra',
        ],
      ],
    ] as const)('executes the deployed %s viewer-request handler', (site, pages) => {
      const behavior = asJson(distributionConfig(site)['DefaultCacheBehavior']);
      const [association] = behavior['FunctionAssociations'] as Json[];
      const [functionId, attribute] = asJson(association?.['FunctionARN'])[
        'Fn::GetAtt'
      ] as string[];
      expect(attribute).toBe('FunctionARN');
      const functions = dev.web.findResources('AWS::CloudFront::Function');
      const properties = asJson(functions[functionId ?? '']?.['Properties']);
      expect(properties['FunctionConfig']).toMatchObject({ Runtime: 'cloudfront-js-2.0' });
      const code = properties['FunctionCode'];
      if (typeof code !== 'string') throw new Error('Expected inline CloudFront function code');
      expect(Buffer.byteLength(code)).toBeLessThanOrEqual(10 * 1024);
      const invoke = new Script(`${code}\nhandler(event)`);

      function check(uri: string, expectedUri: string, method = 'GET') {
        const event = { request: { method, uri, querystring: { return: { value: '%2Fjobs' } } } };
        expect(
          invoke.runInNewContext({ event }, { timeout: 100 }),
          `${method} ${uri.slice(0, 80)}`,
        ).toEqual({
          method,
          uri: expectedUri,
          querystring: { return: { value: '%2Fjobs' } },
        });
      }

      for (const uri of [
        '/',
        '/sign-in',
        '/jobs',
        '/projects/',
        '/onboarding',
        '/linden-compass-workbench-742',
        '/linden-compass-workbench-742/reports/a%20b.%C3%A9/%23notes',
        '/LICENSE',
        '/app-Abc12345.js',
        '/nested/robots.txt',
        '/favicon.ico/',
        '/assets',
        '/api',
        ...pages,
      ]) {
        check(uri, '/index.html');
      }
      check('/linden-compass-workbench-742', '/index.html', 'HEAD');
      for (const method of ['GET', 'HEAD']) {
        for (const uri of [
          '/reports/100%25',
          '/reports/%25off',
          '/reports/%25A',
          '/reports/%2541',
          '/reports/50%25%20off',
          `/reports/%${'25'.repeat(8)}41`,
        ]) {
          check(uri, '/index.html', method);
        }
        for (const uri of [
          '/reports/%252F',
          '/reports/%252e%252e',
          '/reports/%255c',
          '/reports/%25%32F',
          '/reports/%25%32%65.',
          '/reports/%25250a',
          '/reports/%1F',
          '/reports/%257F',
          '/reports/%00',
          '/reports/%C2%9F',
          '/reports/%25C2%2580',
          '/reports/100%',
          '/reports/%2',
          '/reports/%2G',
          '/reports/%E2%82',
          '/reports/%2525252525252F',
          `/reports/%${'25'.repeat(9)}41`,
          `/reports/%${'25'.repeat(4090)}2F`,
        ]) {
          check(uri, uri, method);
        }
        check(`/reports/${'%25'.repeat(2727)}`, '/index.html', method);
      }
      check('/sign-in', '/sign-in', 'POST');
      for (const uri of [
        '/index.html',
        '/robots.txt',
        '/favicon.ico',
        // The logo files in public/brand (sign-in, header and emails).
        '/brand/aptura-mark.png',
        '/brand/aptura-mark.svg',
        '/assets/',
        '/assets/missing',
        '/assets/missing.js',
        '/assets//jobs',
        '/api/',
        '/api/trpc/auth.me',
        '/api/missing',
        '',
        '//',
        '/jobs//',
        '/jobs//details',
        'jobs',
        '/jobs/.',
        '/jobs/../sign-in',
        '/jobs\\',
        '/jobs?details',
        '/jobs#details',
        '/jobs/\u0000',
        '/fake/sign/%',
        '/fake/sign/%2F',
        '/fake/sign/%5c',
        '/fake/sign/%2e%2e',
        '/applicants/%FF',
        '/applicants/%252F',
        '/applicants/%00',
      ]) {
        check(uri, uri);
      }
    });
  });

  describe('secrets and email', () => {
    it('generates a SESSION_SECRET of at least 32 characters', () => {
      dev.data.hasResourceProperties('AWS::SecretsManager::Secret', {
        Name: 'aptura/dev/session-secret',
        GenerateSecretString: Match.objectLike({ PasswordLength: 64 }),
      });
    });

    it('generates INTAKE_KEY_ENCRYPTION_KEY and gives it to the api task only', () => {
      dev.data.hasResourceProperties('AWS::SecretsManager::Secret', {
        Name: 'aptura/dev/intake-key-encryption-key',
        GenerateSecretString: Match.objectLike({ PasswordLength: 43, ExcludePunctuation: true }),
      });
      const secretNames = (name: string) =>
        Object.values(dev.services.findResources('AWS::ECS::TaskDefinition'))
          .flatMap((t) => asJson(t['Properties'])['ContainerDefinitions'] as Json[])
          .filter((c) => c['Name'] === name)
          .flatMap((c) => ((c['Secrets'] as Json[] | undefined) ?? []).map((s) => s['Name']));
      expect(secretNames('api')).toContain('INTAKE_KEY_ENCRYPTION_KEY');
      expect(secretNames('worker')).not.toContain('INTAKE_KEY_ENCRYPTION_KEY');
    });

    it('verifies a domain identity with DKIM and a TLS-required configuration set', () => {
      dev.data.hasResourceProperties('AWS::SES::EmailIdentity', {
        EmailIdentity: 'example.com',
      });
      dev.data.hasResourceProperties('AWS::SES::ConfigurationSet', {
        DeliveryOptions: { TlsPolicy: 'REQUIRE' },
      });
    });
  });

  describe('review fixes', () => {
    it('tags each API origin with the distribution it came through', () => {
      for (const site of ['expert', 'ops'] as const) {
        const config = distributionConfig(site);
        const api = (config['CacheBehaviors'] as Json[]).find(
          (item) => item['PathPattern'] === '/api/*',
        );
        expect(api).toBeDefined();
        const apiOrigin = (config['Origins'] as Json[]).find(
          (item) => item['Id'] === api?.['TargetOriginId'],
        );
        const headers = apiOrigin?.['OriginCustomHeaders'] as Json[];
        const edge = headers.find((h) => h['HeaderName'] === 'X-Aptura-Edge');
        expect(edge?.['HeaderValue'], `${site} X-Aptura-Edge header`).toBe(site);
      }
    });

    it('puts the expert distribution behind a rate limit (block) and the common rule set (count)', () => {
      const acls = Object.values(dev.web.findResources('AWS::WAFv2::WebACL'));
      expect(acls).toHaveLength(2);
      dev.web.hasResourceProperties('AWS::WAFv2::WebACL', {
        Name: 'aptura-dev-expert',
        Scope: 'CLOUDFRONT',
        DefaultAction: { Allow: {} },
        Rules: Match.arrayWith([
          Match.objectLike({
            Action: { Block: {} },
            Statement: {
              RateBasedStatement: Match.objectLike({ Limit: 2000, AggregateKeyType: 'IP' }),
            },
          }),
          Match.objectLike({
            OverrideAction: { Count: {} },
            Statement: {
              ManagedRuleGroupStatement: Match.objectLike({
                VendorName: 'AWS',
                Name: 'AWSManagedRulesCommonRuleSet',
              }),
            },
          }),
        ]),
      });
      expect(distributionConfig('expert')['WebACLId']).toEqual(webAclArn('expert'));
    });

    it('alarms on ELB-generated 5xx, unhealthy and healthy host counts, and a stopped worker', () => {
      dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: 'AWS/ApplicationELB',
        MetricName: 'HTTPCode_ELB_5XX_Count',
        AlarmActions: Match.anyValue(),
      });
      dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: 'AWS/ApplicationELB',
        MetricName: 'UnHealthyHostCount',
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        Threshold: 1,
        AlarmActions: Match.anyValue(),
      });
      dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: 'AWS/ApplicationELB',
        MetricName: 'HealthyHostCount',
        ComparisonOperator: 'LessThanThreshold',
        Threshold: 1,
        AlarmActions: Match.anyValue(),
      });
      dev.services.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: 'ECS/ContainerInsights',
        MetricName: 'RunningTaskCount',
        ComparisonOperator: 'LessThanThreshold',
        Threshold: 1,
        AlarmActions: Match.anyValue(),
      });
    });

    it('verifies the RDS certificate chain and forces TLS server-side', () => {
      dev.data.hasResourceProperties('AWS::SecretsManager::Secret', {
        Name: 'aptura/dev/database-url',
        SecretString: Match.anyValue(),
      });
      const urlSecret = Object.values(dev.data.findResources('AWS::SecretsManager::Secret')).find(
        (secret) => asJson(secret['Properties'])['Name'] === 'aptura/dev/database-url',
      );
      expect(JSON.stringify(urlSecret)).toContain('sslmode=verify-full');
      expect(JSON.stringify(urlSecret)).not.toContain('sslmode=require');
      dev.data.hasResourceProperties('AWS::RDS::DBParameterGroup', {
        Parameters: Match.objectLike({ 'rds.force_ssl': '1' }),
      });
      for (const family of ['api', 'worker']) {
        const def = Object.values(dev.services.findResources('AWS::ECS::TaskDefinition')).find(
          (d) => JSON.stringify(d).includes(`"Name":"${family}"`),
        );
        const container = (
          asJson(def?.['Properties'])['ContainerDefinitions'] as Json[]
        )[0] as Json;
        expect(container['Environment']).toContainEqual({
          Name: 'NODE_EXTRA_CA_CERTS',
          Value: '/etc/ssl/certs/rds-global-bundle.pem',
        });
      }
    });

    it('refuses prod with an example.com email domain', () => {
      expect(() => configFor({ ...prodContext, emailDomain: undefined })).toThrow(/emailDomain/);
    });
  });

  describe('container environment', () => {
    const envSource = readFileSync(
      new URL('../../packages/config/src/env.ts', import.meta.url),
      'utf8',
    );
    const schemaBody = envSource.slice(
      envSource.indexOf('z\n  .object({'),
      envSource.indexOf('.superRefine'),
    );
    const envKeys = [...schemaBody.matchAll(/^ {4}([A-Z][A-Z0-9_]*):/gm)].map(
      (m) => m[1] as string,
    );

    /** Provided by the task role, not by static keys. */
    const intentionallyUnset = new Set([
      'S3_ENDPOINT',
      'SQS_ENDPOINT',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
      // Off when unset. Production never turns on CV parsing or the short AWS demo switch.
      'CV_PARSING',
      'DEMO_DEPLOYMENT_ID',
      // Email stays on SMTP in production. Resend is only for the short AWS demo, behind
      // its safety redirect (docs/email.md).
      'EMAIL_TRANSPORT',
      'RESEND_API_KEY',
      'EMAIL_REDIRECT_TO',
      // The fake AI quality assessor is the default. Context qualityAssessor=claude turns
      // the Claude one on outside prod (see the test below).
      'QUALITY_ASSESSOR',
      // No real postal address exists yet. Unset, the approved demo prints a marked placeholder
      // and production refuses to send email (C55, postalAddressProblem).
      'POSTAL_ADDRESS',
    ]);

    function containerNames(template: Template, family: string): Set<string> {
      const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
      const def = defs.find((d) => JSON.stringify(d).includes(`"${family}"`));
      expect(def, `task definition ${family}`).toBeDefined();
      const container = (asJson(def?.['Properties'])['ContainerDefinitions'] as Json[])[0] as Json;
      const names = [
        ...((container['Environment'] as Json[] | undefined) ?? []).map((e) => String(e['Name'])),
        ...((container['Secrets'] as Json[] | undefined) ?? []).map((s) => String(s['Name'])),
      ];
      return new Set(names);
    }

    it('parses the schema keys it checks against', () => {
      expect(envKeys).toContain('DATABASE_URL');
      expect(envKeys).toContain('TRANSCRIPTION_PROVIDER');
      expect(envKeys.length).toBeGreaterThanOrEqual(22);
    });

    // Wired only with esignProvider=docusign / identityProvider=stripe_identity (tested there).
    const sandboxProviderKeys = new Set([
      'DOCUSIGN_INTEGRATION_KEY',
      'DOCUSIGN_USER_ID',
      'DOCUSIGN_ACCOUNT_ID',
      'DOCUSIGN_PRIVATE_KEY',
      'DOCUSIGN_BASE_URI',
      'DOCUSIGN_HMAC_KEY',
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
    ]);

    for (const family of ['api', 'worker']) {
      it(`wires every env.ts variable into the ${family} container`, () => {
        const names = containerNames(dev.services, family);
        const missing = envKeys.filter(
          (key) =>
            !names.has(key) &&
            !intentionallyUnset.has(key) &&
            !sandboxProviderKeys.has(key) &&
            key !== 'ANTHROPIC_API_KEY' &&
            // Only the api seals and opens intake partner keys (test above).
            !(family === 'worker' && key === 'INTAKE_KEY_ENCRYPTION_KEY'),
        );
        expect(missing).toEqual([]);
        for (const key of intentionallyUnset) expect(names.has(key)).toBe(false);
      });
    }

    it('keeps credentials in Secrets Manager, not plain env', () => {
      const secretNames = ['DATABASE_URL', 'SESSION_SECRET', 'SEED_PASSWORD', 'SMTP_URL'];
      const def = Object.values(dev.services.findResources('AWS::ECS::TaskDefinition'))[0];
      const container = (asJson(def?.['Properties'])['ContainerDefinitions'] as Json[])[0] as Json;
      const plain = ((container['Environment'] as Json[]) ?? []).map((e) => String(e['Name']));
      const secret = ((container['Secrets'] as Json[]) ?? []).map((s) => String(s['Name']));
      for (const name of secretNames) {
        expect(secret).toContain(name);
        expect(plain).not.toContain(name);
      }
    });

    it('injects ANTHROPIC_API_KEY only when the anthropic provider is selected', () => {
      expect(containerNames(dev.services, 'api').has('ANTHROPIC_API_KEY')).toBe(false);
      const anthropic = synth({ llmProvider: 'anthropic' });
      expect(containerNames(anthropic.services, 'api').has('ANTHROPIC_API_KEY')).toBe(true);
      expect(containerNames(anthropic.services, 'worker').has('ANTHROPIC_API_KEY')).toBe(true);
    });
  });
});

describe('infrastructure (prod)', () => {
  let prod: Synthed;

  beforeAll(() => {
    prod = synth(prodContext);
  });

  it('turns Multi-AZ on and keeps the other guarantees', () => {
    prod.data.hasResourceProperties('AWS::RDS::DBInstance', {
      MultiAZ: true,
      DeletionProtection: true,
      BackupRetentionPeriod: 7,
      StorageEncrypted: true,
      PubliclyAccessible: false,
    });
  });

  it('refuses to synth prod with the placeholder certificates', () => {
    expect(() =>
      configFor({
        ...prodContext,
        albCertificateArn: undefined,
        cloudfrontCertificateArn: undefined,
      }),
    ).toThrow(/albCertificateArn, cloudfrontCertificateArn/);
  });

  it('refuses an unknown stage', () => {
    expect(() => configFor({ stage: 'qa' })).toThrow(/stage/);
  });
});

describe('task counts and the demo switch', () => {
  const services = (context: Record<string, unknown>) =>
    Object.values(synth(context).services.findResources('AWS::ECS::Service')).map((s) =>
      asJson(s['Properties']),
    );
  const targets = (context: Record<string, unknown>) =>
    Object.values(
      synth(context).services.findResources('AWS::ApplicationAutoScaling::ScalableTarget'),
    ).map((t) => asJson(t['Properties'])['MinCapacity']);

  it('starts one api and one worker outside prod, two api tasks in prod', () => {
    expect(
      services({})
        .map((s) => s['DesiredCount'])
        .sort(),
    ).toEqual([1, 1]);
    expect(targets({}).sort()).toEqual([1, 1]);
    expect(targets(prodContext).sort()).toEqual([1, 2]);
  });

  it('can start with no tasks so a first deploy migrates before rollout', () => {
    const context = { stage: 'staging', apiMinTasks: '0', workerMinTasks: 0 };
    expect(services(context).map((s) => s['DesiredCount'])).toEqual([0, 0]);
    expect(targets(context)).toEqual([0, 0]);
  });

  it('refuses a task count outside 0 to 10', () => {
    expect(() => configFor({ apiMinTasks: '-1' })).toThrow(/apiMinTasks/);
    expect(() => configFor({ workerMinTasks: 'two' })).toThrow(/workerMinTasks/);
    expect(() => configFor({ apiMinTasks: 11 })).toThrow(/apiMinTasks/);
  });

  it('sets DEMO_DEPLOYMENT_ID only when asked, and never in prod', () => {
    const env = (context: Record<string, unknown>) =>
      Object.values(synth(context).services.findResources('AWS::ECS::TaskDefinition')).flatMap(
        (t) =>
          (asJson(t['Properties'])['ContainerDefinitions'] as Json[])
            .filter((c) => c['Name'] === 'api' || c['Name'] === 'worker')
            .map((c) => (c['Environment'] as Json[]).map((e) => e['Name'])),
      );
    for (const names of env({})) expect(names).not.toContain('DEMO_DEPLOYMENT_ID');
    const id = 'a'.repeat(64);
    for (const names of env({ stage: 'staging', demoDeploymentId: id })) {
      expect(names).toContain('DEMO_DEPLOYMENT_ID');
    }
    expect(() => configFor({ ...prodContext, demoDeploymentId: id })).toThrow(/demoDeploymentId/);
  });

  it('opens ops to every address only with opsAccess=open, keeping rate limit and rules', () => {
    const opsAcl = (context: Record<string, unknown>) =>
      Object.values(synth(context).web.findResources('AWS::WAFv2::WebACL'))
        .map((r) => asJson(r['Properties']))
        .find((p) => String(p['Name']).endsWith('-ops')) as Json;
    const closed = opsAcl({ stage: 'staging', opsAllowedCidrs: ['198.51.100.1/32'] });
    expect(closed['DefaultAction']).toEqual({ Block: {} });
    expect((closed['Rules'] as Json[]).map((r) => r['Name'])).toEqual(['allow-listed-ips']);
    const open = opsAcl({ stage: 'staging', opsAccess: 'open' });
    expect(open['DefaultAction']).toEqual({ Allow: {} });
    expect((open['Rules'] as Json[]).map((r) => r['Name'])).toEqual([
      'rate-limit-per-ip',
      'aws-common-rule-set',
    ]);
    expect(() => configFor({ ...prodContext, opsAccess: 'open' })).toThrow(/opsAccess/);
    expect(() => configFor({ opsAccess: 'everyone' })).toThrow(/opsAccess/);
  });

  it('wires the demo Claude and Resend keys from their own placeholder secrets', () => {
    const id = 'a'.repeat(64);
    const demo = synth({
      stage: 'staging',
      demoDeploymentId: id,
      cvParsing: 'claude',
      emailRedirectTo: 'owner@example.com',
    });
    for (const name of ['anthropic-api-key', 'resend-api-key']) {
      demo.data.hasResourceProperties('AWS::SecretsManager::Secret', {
        Name: `aptura/staging/${name}`,
        SecretString: 'REPLACE_ME',
      });
    }
    const containers = Object.values(demo.services.findResources('AWS::ECS::TaskDefinition'))
      .flatMap((t) => asJson(t['Properties'])['ContainerDefinitions'] as Json[])
      .filter((c) => c['Name'] === 'api' || c['Name'] === 'worker');
    expect(containers).toHaveLength(2);
    for (const c of containers) {
      const plain = Object.fromEntries(
        (c['Environment'] as Json[]).map((e) => [e['Name'], e['Value']]),
      );
      const secret = (c['Secrets'] as Json[]).map((s) => s['Name']);
      expect(plain).toMatchObject({
        CV_PARSING: 'claude',
        EMAIL_TRANSPORT: 'resend',
        EMAIL_REDIRECT_TO: 'owner@example.com',
        EMAIL_FROM: 'Aptura demo <onboarding@resend.dev>',
      });
      expect(secret).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'RESEND_API_KEY']));
      expect(plain).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(plain).not.toHaveProperty('RESEND_API_KEY');
    }
    expect(() => configFor({ stage: 'staging', cvParsing: 'claude' })).toThrow(/demoDeploymentId/);
    expect(() => configFor({ stage: 'staging', emailRedirectTo: 'a@b.co' })).toThrow(
      /demoDeploymentId/,
    );
    expect(() => configFor({ demoDeploymentId: id, cvParsing: 'anthropic' })).toThrow(/cvParsing/);
  });
});

describe('the Claude quality assessor switch', () => {
  const container = (template: Template, name: string) => {
    const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
    const found = defs
      .flatMap((d) => asJson(d['Properties'])['ContainerDefinitions'] as Json[])
      .find((c) => c['Name'] === name);
    if (found === undefined) throw new Error(`no ${name} container`);
    return found;
  };

  it('is off by default', () => {
    const { services } = synth({ stage: 'staging' });
    for (const name of ['api', 'worker']) {
      const env = (container(services, name)['Environment'] as Json[]).map((e) => e['Name']);
      expect(env).not.toContain('QUALITY_ASSESSOR');
    }
  });

  it('reads the hand-made staging key and sets QUALITY_ASSESSOR=claude on both tasks', () => {
    const { services } = synth({ stage: 'staging', qualityAssessor: 'claude' });
    for (const name of ['api', 'worker']) {
      const found = container(services, name);
      expect(found['Environment']).toContainEqual({ Name: 'QUALITY_ASSESSOR', Value: 'claude' });
      const secret = (found['Secrets'] as Json[]).find((s) => s['Name'] === 'ANTHROPIC_API_KEY');
      expect(JSON.stringify(secret)).toContain('secret:aptura/staging/anthropic-api-key');
    }
    // The execution role may read that one secret, by its name prefix.
    expect(JSON.stringify(services.toJSON())).toMatch(
      /secret:aptura\/staging\/anthropic-api-key-\?\?\?\?\?\?/,
    );
  });

  it('keeps the provider-keys secret when the anthropic LLM provider already set the key', () => {
    const { services } = synth({ qualityAssessor: 'claude', llmProvider: 'anthropic' });
    const secret = (container(services, 'api')['Secrets'] as Json[]).find(
      (s) => s['Name'] === 'ANTHROPIC_API_KEY',
    );
    expect(JSON.stringify(secret)).not.toContain('anthropic-api-key');
  });

  it('refuses an unknown value, and prod', () => {
    expect(() => configFor({ qualityAssessor: 'gpt' })).toThrow(/qualityAssessor/);
    expect(() => configFor({ ...prodContext, qualityAssessor: 'claude' })).toThrow(
      /qualityAssessor/,
    );
  });
});

describe('the outreach sequences switch', () => {
  it('sets OUTREACH_SEQUENCES=off on both tasks unless asked for on', () => {
    const values = (context: Record<string, unknown>) =>
      Object.values(synth(context).services.findResources('AWS::ECS::TaskDefinition')).flatMap(
        (t) =>
          (asJson(t['Properties'])['ContainerDefinitions'] as Json[])
            .filter((c) => c['Name'] === 'api' || c['Name'] === 'worker')
            .map(
              (c) =>
                (c['Environment'] as Json[]).find((e) => e['Name'] === 'OUTREACH_SEQUENCES')?.[
                  'Value'
                ],
            ),
      );
    expect(values({})).toEqual(['off', 'off']);
    expect(values({ outreachSequences: 'on' })).toEqual(['on', 'on']);
    expect(() => configFor({ outreachSequences: 'yes' })).toThrow(/outreachSequences/);
  });
});

describe('database credentials', () => {
  it('generates an alphanumeric password Secrets Manager can actually create', () => {
    const { data } = synth({});
    data.hasResourceProperties('AWS::SecretsManager::Secret', {
      GenerateSecretString: Match.objectLike({
        GenerateStringKey: 'password',
        ExcludePunctuation: true,
      }),
    });
  });
});
