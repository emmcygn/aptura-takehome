import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import {
  Aws,
  BootstraplessSynthesizer,
  CfnCondition,
  CfnOutput,
  CfnParameter,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  Tags,
  type App,
} from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { FINAL_UPLOAD_PREFIXES, STAGING_UPLOAD_PREFIXES } from '../data-stack.js';
import { edgeFunctionCode } from './edge.js';

export const DEMO_STACK_NAME = 'aptura-demo-app';
export const RELEASE_DOCUMENT = 'aptura-demo-release';
/** Created by `live.sh access` before the stack, because CloudFormation can't make SecureStrings. */
export const SEED_PASSWORD_PARAMETER = '/aptura-demo/seed-password';
/**
 * Optional. The owner stores it by hand (or with `live.sh claude-key`) as a
 * SecureString with the default key. With it, the CV reader calls Claude;
 * without it, the server still starts and shows demo suggestions.
 */
export const ANTHROPIC_KEY_PARAMETER = '/aptura-demo/anthropic-api-key';
/**
 * Optional, both stored with `live.sh resend-key` as SecureStrings. With both, every email
 * goes through Resend to the one redirect inbox. Without either, email stays unsent as before.
 */
export const RESEND_KEY_PARAMETER = '/aptura-demo/resend-api-key';
export const EMAIL_REDIRECT_PARAMETER = '/aptura-demo/email-redirect-to';
/**
 * Logical IDs of the old Claude-only egress (two routes and a server Elastic IP). The NAT
 * gateway replaces them, so `live.sh update` may remove exactly these.
 */
export const RETIRED_EGRESS = [
  'ClaudeRoute1',
  'ClaudeRoute2',
  'ServerAddress',
  'ServerAddressAssociation',
] as const;
/** Every interface endpoint the private server needs. S3 uses the free gateway endpoint. */
export const INTERFACE_ENDPOINTS = [
  'ssm',
  'ssmmessages',
  'ec2messages',
  'ecr.api',
  'ecr.dkr',
  'sqs',
  'sts',
] as const;

const hostFile = (name: string) =>
  readFileSync(new URL(`../../demo/host/${name}`, import.meta.url), 'utf8');

const allow = (actions: string[], resources: string[], conditions?: Record<string, unknown>) =>
  new iam.PolicyStatement({ actions, resources, ...(conditions ? { conditions } : {}) });

/**
 * One private server and two CloudFront sites for a short demo. It isn't production
 * hosting. It shares nothing with the other stacks and uses no CDK assets or lookups.
 * CloudFront reaches the server through a VPC origin. AWS services are reached through
 * endpoints. The server has no public address. Its outbound HTTPS (Claude, Resend) goes
 * through one NAT gateway in a separate public subnet.
 */
export function createDemoStack(app: App, options: { siteLogin?: boolean } = {}): Stack {
  const siteLogin = options.siteLogin ?? false;
  const stack = new Stack(app, DEMO_STACK_NAME, {
    synthesizer: new BootstraplessSynthesizer(),
    description: 'Short-lived Aptura demo with made-up data. One server, no redundancy.',
  });
  Tags.of(stack).add('project', 'aptura-demo');

  const ami = new CfnParameter(stack, 'AmiId', {
    type: 'AWS::EC2::Image::Id',
    description: 'A fixed Amazon Linux 2023 x86_64 image. Changing it replaces the server.',
  }).valueAsString;
  const instanceType = new CfnParameter(stack, 'InstanceType', {
    type: 'String',
    allowedValues: ['t3.medium', 'c7i-flex.large'],
    description: 'Both have 4 GiB of memory. AWS Free plan accounts may only allow the second.',
  }).valueAsString;
  const prefixList = new CfnParameter(stack, 'CloudFrontPrefixListId', {
    type: 'String',
    allowedPattern: '^pl-[0-9a-f]+$',
    description: "This region's com.amazonaws.global.cloudfront.origin-facing list",
  }).valueAsString;
  const stopAt = new CfnParameter(stack, 'StopAt', {
    type: 'String',
    allowedPattern: '^20[0-9]{2}-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:00$',
    description: 'UTC time to stop the server once, such as 2026-12-04T18:00:00',
  }).valueAsString;

  // ---- Network. The gateway marks the VPC as reachable for CloudFront's VPC origin and
  // serves the NAT gateway's public subnet. The server's private subnet sends internet
  // traffic only to the NAT gateway, which accepts no connections from the internet. The
  // security group lets only HTTPS out and only CloudFront in.
  const vpc = new ec2.CfnVPC(stack, 'Vpc', {
    cidrBlock: '10.42.0.0/24',
    enableDnsHostnames: true,
    enableDnsSupport: true,
  });
  const gateway = new ec2.CfnInternetGateway(stack, 'Gateway');
  const attachment = new ec2.CfnVPCGatewayAttachment(stack, 'GatewayAttachment', {
    vpcId: vpc.ref,
    internetGatewayId: gateway.ref,
  });
  const subnet = new ec2.CfnSubnet(stack, 'Subnet', {
    vpcId: vpc.ref,
    cidrBlock: '10.42.0.0/26',
    availabilityZone: Fn.select(0, Fn.getAzs()),
    mapPublicIpOnLaunch: false,
  });
  const routes = new ec2.CfnRouteTable(stack, 'Routes', { vpcId: vpc.ref });
  const subnetRoutes = new ec2.CfnSubnetRouteTableAssociation(stack, 'SubnetRoutes', {
    subnetId: subnet.ref,
    routeTableId: routes.ref,
  });
  // The NAT gateway lives alone in a public subnet whose only route out is the gateway.
  const publicSubnet = new ec2.CfnSubnet(stack, 'PublicSubnet', {
    vpcId: vpc.ref,
    cidrBlock: '10.42.0.64/28',
    availabilityZone: Fn.select(0, Fn.getAzs()),
    mapPublicIpOnLaunch: false,
  });
  const publicRoutes = new ec2.CfnRouteTable(stack, 'PublicRoutes', { vpcId: vpc.ref });
  new ec2.CfnSubnetRouteTableAssociation(stack, 'PublicSubnetRoutes', {
    subnetId: publicSubnet.ref,
    routeTableId: publicRoutes.ref,
  });
  new ec2.CfnRoute(stack, 'PublicInternetRoute', {
    routeTableId: publicRoutes.ref,
    destinationCidrBlock: '0.0.0.0/0',
    gatewayId: gateway.ref,
  }).addResourceDependency(attachment);
  const natAddress = new ec2.CfnEIP(stack, 'NatAddress', { domain: 'vpc' });
  natAddress.addResourceDependency(attachment);
  const nat = new ec2.CfnNatGateway(stack, 'NatGateway', {
    subnetId: publicSubnet.ref,
    allocationId: natAddress.attrAllocationId,
    connectivityType: 'public',
  });
  new ec2.CfnRoute(stack, 'ServerInternetRoute', {
    routeTableId: routes.ref,
    destinationCidrBlock: '0.0.0.0/0',
    natGatewayId: nat.ref,
  });
  const serverGroup = new ec2.CfnSecurityGroup(stack, 'ServerSecurityGroup', {
    vpcId: vpc.ref,
    groupDescription: 'Demo server: HTTP from CloudFront VPC origins only',
    securityGroupIngress: [
      {
        description: 'HTTP from CloudFront',
        ipProtocol: 'tcp',
        fromPort: 80,
        toPort: 80,
        sourcePrefixListId: prefixList,
      },
    ],
    // Replaces the default allow-all. The endpoints, S3, Claude and Resend are all HTTPS.
    securityGroupEgress: [
      {
        description: 'HTTPS out only',
        ipProtocol: 'tcp',
        fromPort: 443,
        toPort: 443,
        cidrIp: '0.0.0.0/0',
      },
    ],
  });
  const endpointGroup = new ec2.CfnSecurityGroup(stack, 'EndpointSecurityGroup', {
    vpcId: vpc.ref,
    groupDescription: 'AWS service endpoints: HTTPS from the demo server only',
    securityGroupIngress: [
      {
        description: 'HTTPS from the demo server',
        ipProtocol: 'tcp',
        fromPort: 443,
        toPort: 443,
        sourceSecurityGroupId: serverGroup.attrGroupId,
      },
    ],
  });
  const s3Endpoint = new ec2.CfnVPCEndpoint(stack, 'S3Endpoint', {
    vpcId: vpc.ref,
    serviceName: `com.amazonaws.${Aws.REGION}.s3`,
    vpcEndpointType: 'Gateway',
    routeTableIds: [routes.ref],
  });
  const endpoints = INTERFACE_ENDPOINTS.map(
    (service) =>
      new ec2.CfnVPCEndpoint(stack, `Endpoint${service.replace('.', '')}`, {
        vpcId: vpc.ref,
        serviceName: `com.amazonaws.${Aws.REGION}.${service}`,
        vpcEndpointType: 'Interface',
        privateDnsEnabled: true,
        subnetIds: [subnet.ref],
        securityGroupIds: [endpointGroup.attrGroupId],
      }),
  );

  // ---- Data. CloudFormation won't delete a bucket that still has files in it.
  const bucket = (id: string, days: number, cors?: s3.CorsRule[]) =>
    new s3.Bucket(stack, id, {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      lifecycleRules: [
        { expiration: Duration.days(days), abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      removalPolicy: RemovalPolicy.DESTROY,
      ...(cors ? { cors } : {}),
    });
  const queue = (id: string, deadLetterQueue?: sqs.DeadLetterQueue) =>
    new sqs.Queue(stack, id, {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(4),
      visibilityTimeout: Duration.minutes(5),
      receiveMessageWaitTime: Duration.seconds(20),
      removalPolicy: RemovalPolicy.DESTROY,
      ...(deadLetterQueue ? { deadLetterQueue } : {}),
    });
  const jobs = queue('Jobs', { queue: queue('FailedJobs'), maxReceiveCount: 5 });
  const repositories = Object.fromEntries(
    (['api', 'worker', 'postgres'] as const).map((name) => [
      name,
      new ecr.Repository(stack, `${name}Repository`, {
        repositoryName: `aptura-demo/${name}`,
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        encryption: ecr.RepositoryEncryption.AES_256,
        lifecycleRules: [{ maxImageCount: 3 }],
        removalPolicy: RemovalPolicy.DESTROY,
        emptyOnDelete: true,
      }),
    ]),
  ) as Record<'api' | 'worker' | 'postgres', ecr.Repository>;

  // ---- Sites. The server learns the site from X-Aptura-Edge, which CloudFront
  // sets on the origin request and which replaces anything a viewer sends.
  const reviewers = siteLogin ? new cloudfront.KeyValueStore(stack, 'Reviewers') : undefined;
  const access = new cloudfront.Function(stack, 'AccessCheck', {
    code: cloudfront.FunctionCode.fromInline(edgeFunctionCode(siteLogin)),
    runtime: cloudfront.FunctionRuntime.JS_2_0,
    ...(reviewers ? { keyValueStore: reviewers } : {}),
  });

  // ---- Roles. The server can use the app roles, but a container only ever gets its own.
  const role = (id: string, assumedBy: iam.IPrincipal, statements: iam.PolicyStatement[]) =>
    new iam.Role(stack, id, {
      assumedBy,
      inlinePolicies: { access: new iam.PolicyDocument({ statements }) },
    });
  const repositoryArns = Object.values(repositories).map((item) => item.repositoryArn);

  const launch = new ec2.CfnLaunchTemplate(stack, 'ServerSettings', {
    launchTemplateData: {
      metadataOptions: {
        httpEndpoint: 'enabled',
        httpTokens: 'required',
        // A response can't cross Docker's bridge, so containers can't use the server's role.
        httpPutResponseHopLimit: 1,
        instanceMetadataTags: 'disabled',
      },
    },
  });
  const isT3 = new CfnCondition(stack, 'IsT3', {
    expression: Fn.conditionEquals(instanceType, 't3.medium'),
  });
  const backups = bucket('Backups', 7);
  const serverRole = role('ServerRole', new iam.ServicePrincipal('ec2.amazonaws.com'), [
    // These SSM actions don't support narrower resources. The managed SSM policy
    // isn't used because it can read every parameter in the account.
    allow(
      [
        'ssm:UpdateInstanceInformation',
        'ssmmessages:CreateControlChannel',
        'ssmmessages:CreateDataChannel',
        'ssmmessages:OpenControlChannel',
        'ssmmessages:OpenDataChannel',
        'ec2messages:AcknowledgeMessage',
        'ec2messages:DeleteMessage',
        'ec2messages:FailMessage',
        'ec2messages:GetEndpoint',
        'ec2messages:GetMessages',
        'ec2messages:SendReply',
        'ecr:GetAuthorizationToken',
      ],
      ['*'],
    ),
    allow(
      ['ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'],
      repositoryArns,
    ),
    allow(
      ['ssm:GetParameter'],
      [
        stack.formatArn({
          service: 'ssm',
          resource: 'parameter',
          resourceName: SEED_PASSWORD_PARAMETER.slice(1),
        }),
        stack.formatArn({
          service: 'ssm',
          resource: 'parameter',
          resourceName: ANTHROPIC_KEY_PARAMETER.slice(1),
        }),
        ...[RESEND_KEY_PARAMETER, EMAIL_REDIRECT_PARAMETER].map((name) =>
          stack.formatArn({ service: 'ssm', resource: 'parameter', resourceName: name.slice(1) }),
        ),
      ],
    ),
    allow(['s3:GetObject', 's3:PutObject'], [backups.arnForObjects('*')]),
  ]);
  const server = new ec2.CfnInstance(stack, 'Server', {
    imageId: ami,
    instanceType,
    subnetId: subnet.ref,
    securityGroupIds: [serverGroup.attrGroupId],
    iamInstanceProfile: new iam.CfnInstanceProfile(stack, 'ServerProfile', {
      roles: [serverRole.roleName],
    }).ref,
    launchTemplate: { launchTemplateId: launch.ref, version: launch.attrLatestVersionNumber },
    creditSpecification: Fn.conditionIf(isT3.logicalId, { CPUCredits: 'standard' }, Aws.NO_VALUE),
    disableApiTermination: true,
    instanceInitiatedShutdownBehavior: 'stop',
    monitoring: false,
    blockDeviceMappings: [
      {
        deviceName: '/dev/xvda',
        ebs: { encrypted: true, volumeSize: 20, volumeType: 'gp3', deleteOnTermination: true },
      },
    ],
    userData: Fn.base64(hostFile('install.sh')),
  });
  // Packages and the SSM agent need the endpoints from the first boot.
  server.addResourceDependency(subnetRoutes);
  server.addResourceDependency(s3Endpoint);
  for (const endpoint of endpoints) server.addResourceDependency(endpoint);

  const vpcOrigin = new cloudfront.CfnVpcOrigin(stack, 'ServerOrigin', {
    vpcOriginEndpointConfig: {
      name: 'aptura-demo-server',
      arn: stack.formatArn({ service: 'ec2', resource: 'instance', resourceName: server.ref }),
      httpPort: 80,
      httpsPort: 443,
      originProtocolPolicy: 'http-only',
    },
  });
  vpcOrigin.addResourceDependency(attachment);
  const sharedOrigin = cloudfront.VpcOrigin.fromVpcOriginAttributes(stack, 'SharedOrigin', {
    vpcOriginId: vpcOrigin.attrId,
    vpcOriginArn: vpcOrigin.attrArn,
  });

  const site = (name: 'Expert' | 'Ops') => {
    const pages = bucket(`${name}Site`, 14);
    const pagesOrigin = origins.S3BucketOrigin.withOriginAccessControl(pages);
    const common = {
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      functionAssociations: [
        { function: access, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
      ],
    };
    const distribution = new cloudfront.Distribution(stack, `${name}Distribution`, {
      comment: `aptura-demo ${name}`,
      httpVersion: cloudfront.HttpVersion.HTTP2,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: { ...common, origin: pagesOrigin },
      additionalBehaviors: {
        '/assets/*': { ...common, origin: pagesOrigin },
        '/api/*': {
          ...common,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          origin: origins.VpcOrigin.withVpcOrigin(sharedOrigin, {
            domainName: server.attrPrivateDnsName,
            readTimeout: Duration.seconds(60),
            customHeaders: { 'X-Aptura-Edge': name.toLowerCase() },
          }),
        },
      },
    });
    new CfnOutput(stack, `${name}Url`, { value: `https://${distribution.distributionDomainName}` });
    new CfnOutput(stack, `${name}BucketName`, { value: pages.bucketName });
    new CfnOutput(stack, `${name}DistributionId`, { value: distribution.distributionId });
    return `https://${distribution.distributionDomainName}`;
  };
  const expertUrl = site('Expert');
  const opsUrl = site('Ops');

  const uploads = bucket('Uploads', 14, [
    {
      allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET, s3.HttpMethods.HEAD],
      allowedOrigins: [expertUrl, opsUrl],
      allowedHeaders: ['Content-Type', 'Content-Length'],
      exposedHeaders: ['ETag'],
      maxAge: 3000,
    },
  ]);
  const objects = (prefixes: readonly string[]) =>
    prefixes.map((prefix) => uploads.arnForObjects(`${prefix}*`));
  const cleanup = [...FINAL_UPLOAD_PREFIXES, ...STAGING_UPLOAD_PREFIXES];
  // HEAD on a missing key needs a one-key check, as in the main services stack.
  const probe = (prefixes: readonly string[]) =>
    allow(['s3:ListBucket'], [uploads.bucketArn], {
      StringLike: { 's3:prefix': prefixes.map((prefix) => `${prefix}*`) },
      NumericEquals: { 's3:max-keys': 1 },
    });
  const apiRole = role('ApiRole', serverRole, [
    allow(['s3:GetObject'], objects([...cleanup, 'contracts/'])),
    allow(['s3:PutObject'], objects([...STAGING_UPLOAD_PREFIXES, 'cv/final/', 'document/final/'])),
    probe(STAGING_UPLOAD_PREFIXES),
    allow(['sqs:GetQueueAttributes'], [jobs.queueArn]),
  ]);
  const workerRole = role('WorkerRole', serverRole, [
    allow(['s3:GetObject', 's3:DeleteObject'], objects(cleanup)),
    probe(cleanup),
    allow(['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:SendMessage'], [jobs.queueArn]),
  ]);
  // The one-time seed writes demo CVs and contract PDFs anywhere in the uploads bucket.
  const seedRole = role('SeedRole', serverRole, [
    allow(['s3:GetObject', 's3:PutObject'], [uploads.arnForObjects('*')]),
    allow(['s3:ListBucket'], [uploads.bucketArn]),
  ]);

  // ---- One stop at a typed time. It deletes nothing and doesn't run twice.
  const stopRole = role('StopRole', new iam.ServicePrincipal('scheduler.amazonaws.com'), [
    allow(
      ['ec2:StopInstances'],
      [stack.formatArn({ service: 'ec2', resource: 'instance', resourceName: server.ref })],
    ),
  ]);
  new scheduler.CfnSchedule(stack, 'StopServer', {
    flexibleTimeWindow: { mode: 'OFF' },
    scheduleExpression: `at(${stopAt})`,
    scheduleExpressionTimezone: 'UTC',
    target: {
      arn: 'arn:aws:scheduler:::aws-sdk:ec2:stopInstances',
      roleArn: stopRole.roleArn,
      input: stack.toJsonString({ InstanceIds: [server.ref] }),
      retryPolicy: { maximumRetryAttempts: 10, maximumEventAgeInSeconds: 3600 },
    },
  });

  // ---- The only command that runs on the server. Scripts are base64 so SSM can't
  // mistake anything in them for a parameter.
  const config = stack.toJsonString({
    region: stack.region,
    expertUrl,
    opsUrl,
    uploadsBucket: uploads.bucketName,
    backupBucket: backups.bucketName,
    queueUrl: jobs.queueUrl,
    apiRepository: repositories.api.repositoryUri,
    workerRepository: repositories.worker.repositoryUri,
    postgresRepository: repositories.postgres.repositoryUri,
    apiRoleArn: apiRole.roleArn,
    workerRoleArn: workerRole.roleArn,
    seedRoleArn: seedRole.roleArn,
    seedPasswordParameter: SEED_PASSWORD_PARAMETER,
    anthropicKeyParameter: ANTHROPIC_KEY_PARAMETER,
    resendKeyParameter: RESEND_KEY_PARAMETER,
    emailRedirectParameter: EMAIL_REDIRECT_PARAMETER,
  });
  // Compressed, so the scripts fit in a template sent inline (51,200 bytes).
  const install = (name: string) =>
    `printf %s '${gzipSync(hostFile(name), { level: 9 }).toString('base64')}' | base64 -d | gunzip > /opt/aptura/${name}`;
  const digest = { type: 'String', allowedPattern: '^sha256:[0-9a-f]{64}$' };
  new ssm.CfnDocument(stack, 'ReleaseDocument', {
    name: RELEASE_DOCUMENT,
    documentType: 'Command',
    updateMethod: 'NewVersion',
    content: {
      schemaVersion: '2.2',
      description: 'Release, roll back or seed the Aptura demo',
      parameters: {
        Action: { type: 'String', allowedValues: ['release', 'rollback', 'seed'] },
        ApiDigest: digest,
        WorkerDigest: digest,
        PostgresDigest: digest,
      },
      mainSteps: [
        {
          action: 'aws:runShellScript',
          name: 'release',
          inputs: {
            timeoutSeconds: '1500',
            runCommand: [
              'set -eu',
              'umask 077',
              'mkdir -p /opt/aptura /var/lib/aptura',
              "cat > /var/lib/aptura/config.json <<'APTURA_CONFIG'",
              config,
              'APTURA_CONFIG',
              install('credentials.sh'),
              install('release.sh'),
              'chmod 0700 /opt/aptura/*.sh',
              '/opt/aptura/release.sh {{ Action }} {{ ApiDigest }} {{ WorkerDigest }} {{ PostgresDigest }}',
            ],
          },
        },
      ],
    },
  });

  new CfnOutput(stack, 'ServerId', { value: server.ref });
  if (reviewers) new CfnOutput(stack, 'ReviewersArn', { value: reviewers.keyValueStoreArn });
  for (const [name, item] of Object.entries(repositories)) {
    new CfnOutput(stack, `${name}RepositoryUri`, { value: item.repositoryUri });
  }
  return stack;
}
