import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import { isProd, type InfraConfig } from './config.js';
import {
  API_PUT_PREFIXES,
  FINAL_UPLOAD_PREFIXES,
  PROVIDER_STATE_PREFIX,
  STAGING_UPLOAD_PREFIXES,
  type DataStack,
} from './data-stack.js';
import { API_PORT, type NetworkStack } from './network-stack.js';

export interface ServicesStackProps extends StackProps {
  config: InfraConfig;
  network: NetworkStack;
  data: DataStack;
}

/** Header CloudFront adds so that only CloudFront gets an answer from the ALB. */
export const ORIGIN_VERIFY_HEADER = 'X-Origin-Verify';

/** ECS cluster, ALB, the api and worker services, and their alarms. */
export class ServicesStack extends Stack {
  readonly cluster: ecs.Cluster;
  readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  readonly apiService: ecs.FargateService;
  readonly workerService: ecs.FargateService;
  readonly alertTopic: sns.Topic;

  constructor(scope: Construct, id: string, props: ServicesStackProps) {
    super(scope, id, props);
    const { config, network, data } = props;
    const prod = isProd(config);
    const logRetention = prod ? logs.RetentionDays.THREE_MONTHS : logs.RetentionDays.ONE_MONTH;
    const logRemoval = prod ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

    this.cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: `aptura-${config.stage}`,
      vpc: network.vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
    });

    // ---- Container environment, shared by api and worker (every variable in packages/config/src/env.ts)
    const environment: Record<string, string> = {
      NODE_ENV: 'production',
      // Contract with the api/worker Dockerfiles: they bake the RDS global CA
      // bundle at this path so `sslmode=verify-full` can verify the server.
      NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/rds-global-bundle.pem',
      S3_REGION: this.region,
      SQS_REGION: this.region,
      S3_BUCKET: data.uploadsBucket.bucketName,
      SQS_QUEUE_URL: data.queue.queueUrl,
      EMAIL_FROM: config.emailFrom,
      // The API is same-origin under the expert distribution at /api.
      API_URL: `https://${config.expertDomain}/api`,
      EXPERT_APP_URL: `https://${config.expertDomain}`,
      OPS_APP_URL: `https://${config.opsDomain}`,
      LLM_PROVIDER: config.llmProvider,
      EMBEDDING_PROVIDER: config.embeddingProvider,
      IDENTITY_PROVIDER: config.identityProvider,
      ESIGN_PROVIDER: config.esignProvider,
      TRANSCRIPTION_PROVIDER: config.transcriptionProvider,
      // Off unless the stack is deployed with context outreachSequences=on (docs/outbound.md).
      OUTREACH_SEQUENCES: config.outreachSequences,
      ...(config.demoDeploymentId === undefined
        ? {}
        : { DEMO_DEPLOYMENT_ID: config.demoDeploymentId }),
    };
    const secrets: Record<string, ecs.Secret> = {
      DATABASE_URL: ecs.Secret.fromSecretsManager(data.databaseUrlSecret),
      SMTP_URL: ecs.Secret.fromSecretsManager(data.smtpUrlSecret),
      SESSION_SECRET: ecs.Secret.fromSecretsManager(data.sessionSecret),
      SEED_PASSWORD: ecs.Secret.fromSecretsManager(data.seedPasswordSecret),
    };
    // Demo only (config.ts requires demoDeploymentId). Placeholder keys fall back
    // safely in packages/config/src/env.ts.
    if (data.anthropicKeySecret !== undefined) {
      environment['CV_PARSING'] = 'claude';
      secrets['ANTHROPIC_API_KEY'] = ecs.Secret.fromSecretsManager(data.anthropicKeySecret);
    }
    if (data.resendKeySecret !== undefined && config.emailRedirectTo !== undefined) {
      environment['EMAIL_TRANSPORT'] = 'resend';
      environment['EMAIL_REDIRECT_TO'] = config.emailRedirectTo;
      environment['EMAIL_FROM'] = config.resendFrom;
      secrets['RESEND_API_KEY'] = ecs.Secret.fromSecretsManager(data.resendKeySecret);
    }
    // DocuSign and Stripe Identity sandboxes. The worker's recovery sweep asks the same
    // provider, so both tasks get the keys. Placeholders fall back to the fakes.
    for (const [env, secret] of Object.entries(data.sandboxProviderSecrets)) {
      secrets[env] = ecs.Secret.fromSecretsManager(secret);
    }
    if (config.esignProvider === 'docusign') {
      environment['DOCUSIGN_BASE_URI'] = 'https://demo.docusign.net';
    }
    if (config.llmProvider === 'anthropic') {
      secrets['ANTHROPIC_API_KEY'] = ecs.Secret.fromSecretsManager(
        data.providerKeysSecret,
        'ANTHROPIC_API_KEY',
      );
    }
    // The quality module's Claude assessor (docs/quality-rubric.md). Ops runs it
    // from the eval and rubric pages. Its key is a plain-text secret made by
    // hand, so CDK never holds it; the execution role may read only that one.
    if (config.qualityAssessor === 'claude') {
      environment['QUALITY_ASSESSOR'] = 'claude';
      if (secrets['ANTHROPIC_API_KEY'] === undefined) {
        secrets['ANTHROPIC_API_KEY'] = ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'QualityAssessorKey',
            `aptura/${config.stage}/anthropic-api-key`,
          ),
        );
      }
    }

    const objectArns = (prefixes: readonly string[]) =>
      prefixes.map((prefix) => data.uploadsBucket.arnForObjects(`${prefix}*`));
    const cleanupPrefixes = [...FINAL_UPLOAD_PREFIXES, ...STAGING_UPLOAD_PREFIXES];

    const serviceLogGroup = (name: 'Api' | 'Worker') =>
      new logs.LogGroup(this, `${name}LogGroup`, {
        logGroupName: `/aptura/${config.stage}/${name.toLowerCase()}`,
        retention: logRetention,
        removalPolicy: logRemoval,
      });
    const apiLogs = serviceLogGroup('Api');
    const workerLogs = serviceLogGroup('Worker');

    const taskDefinition = (
      name: 'Api' | 'Worker',
      repository: DataStack['apiRepository'],
      queueActions: string[],
    ): ecs.FargateTaskDefinition => {
      const lower = name.toLowerCase();
      const definition = new ecs.FargateTaskDefinition(this, `${name}TaskDef`, {
        family: `aptura-${config.stage}-${lower}`,
        cpu: 512,
        memoryLimitMiB: 1024,
        runtimePlatform: {
          operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
          cpuArchitecture: ecs.CpuArchitecture.X86_64,
        },
      });
      const container = definition.addContainer(lower, {
        image: ecs.ContainerImage.fromEcrRepository(repository, config.imageTag),
        environment,
        // Only the api encrypts and reads intake partner keys.
        secrets:
          name === 'Api'
            ? {
                ...secrets,
                INTAKE_KEY_ENCRYPTION_KEY: ecs.Secret.fromSecretsManager(
                  data.intakeKeyEncryptionSecret,
                ),
              }
            : secrets,
        stopTimeout: Duration.seconds(120),
        logging: ecs.LogDrivers.awsLogs({
          streamPrefix: lower,
          logGroup: name === 'Api' ? apiLogs : workerLogs,
        }),
        ...(name === 'Api'
          ? {
              portMappings: [{ containerPort: API_PORT }],
              healthCheck: {
                command: [
                  'CMD-SHELL',
                  `node -e "fetch('http://127.0.0.1:${API_PORT}/healthz',{signal:AbortSignal.timeout(2500)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"`,
                ],
                interval: Duration.seconds(30),
                timeout: Duration.seconds(5),
                retries: 3,
                startPeriod: Duration.seconds(90),
              },
            }
          : {
              healthCheck: {
                command: [
                  'CMD-SHELL',
                  `node -e "process.exit(Date.now()-require('node:fs').statSync('/tmp/aptura-worker-heartbeat',{throwIfNoEntry:false})?.mtimeMs<45000?0:1)"`,
                ],
                interval: Duration.seconds(30),
                timeout: Duration.seconds(5),
                retries: 2,
                startPeriod: Duration.seconds(30),
              },
            }),
      });

      if (name === 'Api') {
        // A diagnostic check in its own nonessential container. The ECS health
        // check can never fail because readiness failed or timed out.
        const sampler = definition.addContainer('readiness', {
          image: ecs.ContainerImage.fromEcrRepository(repository, config.imageTag),
          essential: false,
          stopTimeout: Duration.seconds(2),
          logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'readiness', logGroup: apiLogs }),
          command: [
            'node',
            '-e',
            [
              "const {setTimeout: sleep} = require('node:timers/promises'); process.on('SIGTERM', () => process.exit(0));",
              '(async () => { while (true) {',
              `const ready = await fetch('http://127.0.0.1:${API_PORT}/readyz', {signal: AbortSignal.timeout(2500)}).then(r => r.ok, () => false);`,
              "if (!ready) console.log(JSON.stringify({msg: 'database readiness failed'}));",
              'await sleep(30000);',
              '} })();',
            ].join(' '),
          ],
        });
        sampler.addContainerDependencies({
          container,
          condition: ecs.ContainerDependencyCondition.HEALTHY,
        });
      }

      definition.addToTaskRolePolicy(
        new iam.PolicyStatement({ actions: queueActions, resources: [data.queue.queueArn] }),
      );
      return definition;
    };

    const apiTask = taskDefinition('Api', data.apiRepository, ['sqs:GetQueueAttributes']);
    const workerTask = taskDefinition('Worker', data.workerRepository, [
      'sqs:ReceiveMessage',
      'sqs:DeleteMessage',
      'sqs:SendMessage',
    ]);
    apiTask.addToTaskRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: objectArns([...cleanupPrefixes, 'contracts/']),
      }),
    );
    apiTask.addToTaskRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: objectArns(API_PUT_PREFIXES),
      }),
    );
    workerTask.addToTaskRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:DeleteObject'],
        resources: objectArns(cleanupPrefixes),
      }),
    );
    if (Object.keys(data.sandboxProviderSecrets).length > 0) {
      for (const task of [apiTask, workerTask]) {
        task.addToTaskRolePolicy(
          new iam.PolicyStatement({
            actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
            resources: objectArns([PROVIDER_STATE_PREFIX]),
          }),
        );
        // A missing record must read as 404, not 403.
        task.addToTaskRolePolicy(
          new iam.PolicyStatement({
            actions: ['s3:ListBucket'],
            resources: [data.uploadsBucket.bucketArn],
            conditions: {
              StringLike: { 's3:prefix': [`${PROVIDER_STATE_PREFIX}*`] },
              NumericEquals: { 's3:max-keys': 1 },
            },
          }),
        );
      }
    }
    // HEAD on a missing key needs a one-key existence probe.
    for (const [task, prefixes] of [
      [apiTask, STAGING_UPLOAD_PREFIXES],
      [workerTask, cleanupPrefixes],
    ] as const) {
      task.addToTaskRolePolicy(
        new iam.PolicyStatement({
          actions: ['s3:ListBucket'],
          resources: [data.uploadsBucket.bucketArn],
          conditions: {
            StringLike: { 's3:prefix': prefixes.map((prefix) => `${prefix}*`) },
            NumericEquals: { 's3:max-keys': 1 },
          },
        }),
      );
    }

    const privateSubnets: ec2.SubnetSelection = {
      subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
    };
    const rollout = {
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true },
      enableECSManagedTags: true,
      propagateTags: ecs.PropagatedTagSource.SERVICE,
      assignPublicIp: false,
      vpcSubnets: privateSubnets,
    } as const;

    this.apiService = new ecs.FargateService(this, 'ApiService', {
      ...rollout,
      cluster: this.cluster,
      taskDefinition: apiTask,
      desiredCount: config.apiMinTasks,
      securityGroups: [network.apiSecurityGroup],
      healthCheckGracePeriod: Duration.seconds(120),
    });
    this.workerService = new ecs.FargateService(this, 'WorkerService', {
      ...rollout,
      cluster: this.cluster,
      taskDefinition: workerTask,
      desiredCount: config.workerMinTasks,
      securityGroups: [network.workerSecurityGroup],
    });

    // ---- ALB: HTTPS only, and only CloudFront (via the shared header) gets through.
    this.loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc: network.vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: network.albSecurityGroup,
      dropInvalidHeaderFields: true,
      deletionProtection: prod,
    });
    this.loadBalancer.addListener('Http', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      open: false,
      defaultAction: elbv2.ListenerAction.redirect({
        protocol: 'HTTPS',
        port: '443',
        permanent: true,
      }),
    });
    const https = this.loadBalancer.addListener('Https', {
      port: 443,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      certificates: [elbv2.ListenerCertificate.fromArn(config.albCertificateArn)],
      sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
      open: false,
      defaultAction: elbv2.ListenerAction.fixedResponse(403, {
        contentType: 'text/plain',
        messageBody: 'Forbidden',
      }),
    });
    const apiTargets = https.addTargets('Api', {
      priority: 10,
      conditions: [
        elbv2.ListenerCondition.httpHeader(ORIGIN_VERIFY_HEADER, [
          data.originVerifySecret.secretValue.unsafeUnwrap(),
        ]),
      ],
      protocol: elbv2.ApplicationProtocol.HTTP,
      port: API_PORT,
      targets: [this.apiService],
      deregistrationDelay: Duration.seconds(30),
      // Startup gates listening on schema readiness. After startup, shared DB
      // outages leave the API running and are reported independently.
      healthCheck: {
        path: '/healthz',
        healthyHttpCodes: '200',
        interval: Duration.seconds(15),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });

    // ---- Autoscaling
    const apiScaling = this.apiService.autoScaleTaskCount({
      minCapacity: config.apiMinTasks,
      maxCapacity: 10,
    });
    apiScaling.scaleOnCpuUtilization('Cpu', {
      targetUtilizationPercent: 60,
      scaleOutCooldown: Duration.minutes(1),
      scaleInCooldown: Duration.minutes(5),
    });

    const workerScaling = this.workerService.autoScaleTaskCount({
      minCapacity: config.workerMinTasks,
      maxCapacity: 10,
    });
    workerScaling.scaleOnMetric('QueueDepth', {
      metric: data.queue.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(1),
        statistic: 'Maximum',
      }),
      adjustmentType: appscaling.AdjustmentType.CHANGE_IN_CAPACITY,
      cooldown: Duration.minutes(2),
      scalingSteps: [
        { upper: 0, change: -1 },
        { lower: 20, change: +1 },
        { lower: 100, change: +3 },
        { lower: 500, change: +5 },
      ],
    });

    // ---- Alarms. SNS topics need a customer-managed key for CloudWatch to publish to them.
    const alertKey = new kms.Key(this, 'AlertKey', {
      enableKeyRotation: true,
      description: `aptura-${config.stage} alert topic`,
    });
    alertKey.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
        resources: ['*'],
      }),
    );
    this.alertTopic = new sns.Topic(this, 'AlertTopic', {
      topicName: `aptura-${config.stage}-alerts`,
      masterKey: alertKey,
      enforceSSL: true,
    });
    if (config.alertEmail !== undefined) {
      this.alertTopic.addSubscription(new subscriptions.EmailSubscription(config.alertEmail));
    }
    const notify = new cwActions.SnsAction(this.alertTopic);

    const requests = this.loadBalancer.metrics.requestCount({
      period: Duration.minutes(5),
      statistic: 'Sum',
    });
    const serverErrors = this.loadBalancer.metrics.httpCodeTarget(
      elbv2.HttpCodeTarget.TARGET_5XX_COUNT,
      { period: Duration.minutes(5), statistic: 'Sum' },
    );
    new cloudwatch.Alarm(this, 'Api5xxAlarm', {
      alarmName: `aptura-${config.stage}-api-5xx-rate`,
      alarmDescription:
        'More than 5% of API requests returned 5xx over 5 minutes (min 20 requests)',
      metric: new cloudwatch.MathExpression({
        expression: 'IF(requests > 20, 100 * errors / requests, 0)',
        usingMetrics: { requests, errors: serverErrors },
        period: Duration.minutes(5),
        label: 'API 5xx %',
      }),
      threshold: 5,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);

    // Track ALB-generated failures separately from the API's request-level 503s.
    new cloudwatch.Alarm(this, 'AlbServerErrorAlarm', {
      alarmName: `aptura-${config.stage}-alb-5xx`,
      alarmDescription: 'The load balancer itself returned 5xx (no healthy targets, or overload)',
      metric: this.loadBalancer.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, {
        period: Duration.minutes(1),
        statistic: 'Sum',
      }),
      threshold: 0,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);
    new cloudwatch.Alarm(this, 'ApiUnhealthyHostsAlarm', {
      alarmName: `aptura-${config.stage}-api-unhealthy-hosts`,
      alarmDescription: 'At least one api target is failing its /healthz liveness check',
      metric: apiTargets.metrics.unhealthyHostCount({
        period: Duration.minutes(1),
        statistic: 'Maximum',
      }),
      threshold: 1,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);
    new cloudwatch.Alarm(this, 'ApiNoHealthyHostsAlarm', {
      alarmName: `aptura-${config.stage}-api-no-healthy-hosts`,
      alarmDescription: 'No healthy api targets: the API is down',
      metric: apiTargets.metrics.healthyHostCount({
        period: Duration.minutes(1),
        statistic: 'Minimum',
      }),
      threshold: 1,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    }).addAlarmAction(notify);
    new cloudwatch.Alarm(this, 'WorkerNotRunningAlarm', {
      alarmName: `aptura-${config.stage}-worker-not-running`,
      alarmDescription: 'No worker task is running, so jobs are not being processed',
      metric: new cloudwatch.Metric({
        namespace: 'ECS/ContainerInsights',
        metricName: 'RunningTaskCount',
        dimensionsMap: {
          ClusterName: this.cluster.clusterName,
          ServiceName: this.workerService.serviceName,
        },
        period: Duration.minutes(1),
        statistic: 'Minimum',
      }),
      threshold: 1,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    }).addAlarmAction(notify);

    new cloudwatch.Alarm(this, 'DeadLetterQueueAlarm', {
      alarmName: `aptura-${config.stage}-dlq-not-empty`,
      alarmDescription: 'A job exhausted its retries and landed in the dead-letter queue',
      metric: data.deadLetterQueue.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(1),
        statistic: 'Maximum',
      }),
      threshold: 0,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);

    const logAlarm = (id: string, name: string, logGroup: logs.ILogGroup, pattern: string) => {
      const filter = new logs.MetricFilter(this, `${id}Filter`, {
        logGroup,
        filterPattern: logs.FilterPattern.literal(pattern),
        metricNamespace: `Aptura/${config.stage}`,
        metricName: id,
      });
      new cloudwatch.Alarm(this, `${id}Alarm`, {
        alarmName: `aptura-${config.stage}-${name}`,
        metric: filter.metric({ statistic: 'Sum', period: Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(notify);
    };
    logAlarm(
      'DatabaseReadiness',
      'database-readiness',
      apiLogs,
      '{ $.msg = "database readiness failed" }',
    );
    const workerMetric = (metricName: string, metricValue: string) =>
      new logs.MetricFilter(this, `${metricName}Filter`, {
        logGroup: workerLogs,
        filterPattern: logs.FilterPattern.literal('{ $.msg = "outbox: state sampled" }'),
        metricNamespace: `Aptura/${config.stage}`,
        metricName,
        metricValue,
      }).metric({ statistic: 'Maximum', period: Duration.minutes(1) });

    for (const [metricName, metricValue] of [
      ['RecoveryLastSuccess', '$.lastSuccess'],
      ['RecoveryFailures', '$.failures'],
      ['RecoveryStuck', '$.stuck'],
    ] as const) {
      new logs.MetricFilter(this, `${metricName}Filter`, {
        logGroup: workerLogs,
        filterPattern: logs.FilterPattern.literal(
          `{ $.msg = "recovery: state sampled" && ${metricValue} >= 0 }`,
        ),
        metricNamespace: `Aptura/${config.stage}`,
        metricName,
        metricValue,
        dimensions: { Hook: '$.hook' },
      });
    }

    new cloudwatch.Alarm(this, 'OutboxMonitorMissingAlarm', {
      alarmName: `aptura-${config.stage}-outbox-monitor-missing`,
      metric: workerMetric('OutboxMonitorHeartbeat', '$.heartbeat'),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    }).addAlarmAction(notify);

    for (const [id, name, field, threshold, comparisonOperator] of [
      [
        'OldestUnsentOutbox',
        'oldest-unsent-outbox',
        '$.oldestUnsentSeconds',
        300,
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      ],
      [
        'QuarantinedOutbox',
        'quarantined-outbox',
        '$.quarantinedCount',
        0,
        cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      ],
      [
        'ExpiredSentOutbox',
        'expired-sent-outbox',
        '$.expiredSentCount',
        0,
        cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      ],
    ] as const) {
      new cloudwatch.Alarm(this, `${id}Alarm`, {
        alarmName: `aptura-${config.stage}-${name}`,
        metric: workerMetric(id, field),
        threshold,
        comparisonOperator,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.MISSING,
      }).addAlarmAction(notify);
    }
    logAlarm(
      'QueueIoFailure',
      'queue-io-failure',
      workerLogs,
      '{ ($.msg = "outbox: send failed; will retry" && $.level = "error") || $.msg = "queue: receive failed; retrying" || $.msg = "queue: delete failed; job may run again" || $.msg = "outbox: age check failed" || $.msg = "outbox: relay failed; will retry" }',
    );

    for (const [label, queue] of [
      ['source', data.queue],
      ['dlq', data.deadLetterQueue],
    ] as const) {
      new cloudwatch.Alarm(this, `QueueAge-${label}`, {
        alarmName: `aptura-${config.stage}-queue-age-${label}`,
        metric: queue.metricApproximateAgeOfOldestMessage({
          statistic: 'Maximum',
          period: Duration.minutes(1),
        }),
        threshold: Duration.hours(1).toSeconds(),
        evaluationPeriods: 2,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(notify);
    }

    new cloudwatch.Alarm(this, 'DatabaseCpuAlarm', {
      alarmName: `aptura-${config.stage}-db-cpu`,
      alarmDescription: 'Database CPU above 80% for 15 minutes',
      metric: data.database.metricCPUUtilization({ period: Duration.minutes(5) }),
      threshold: 80,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);

    new CfnOutput(this, 'AlbDnsName', {
      value: this.loadBalancer.loadBalancerDnsName,
      description: `Point a DNS record for ${config.apiDomain} here`,
    });
  }
}
