import { Stack, type StackProps, RemovalPolicy } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { isProd, type InfraConfig } from './config.js';

export interface NetworkStackProps extends StackProps {
  config: InfraConfig;
}

export const API_PORT = 4000;
export const DB_PORT = 5432;

/**
 * VPC plus every security group. Keeping the groups (and the rules between
 * them) in one stack makes the network policy readable in one place and
 * avoids cross-stack cycles between the database and the services.
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly albSecurityGroup: ec2.SecurityGroup;
  readonly apiSecurityGroup: ec2.SecurityGroup;
  readonly workerSecurityGroup: ec2.SecurityGroup;
  readonly dbSecurityGroup: ec2.SecurityGroup;

  private readonly zones: string[];

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const { config } = props;
    this.zones = [`${config.region}a`, `${config.region}b`];

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      // One NAT per AZ in prod so an AZ outage does not cut off egress.
      natGateways: isProd(config) ? 2 : 1,
      subnetConfiguration: [
        { name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'Private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
        { name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      restrictDefaultSecurityGroup: true,
    });

    // S3 traffic from tasks stays on the AWS network and off the NAT bill.
    this.vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 });

    this.vpc.addFlowLog('FlowLog', {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(
        new logs.LogGroup(this, 'FlowLogGroup', {
          retention: isProd(config)
            ? logs.RetentionDays.THREE_MONTHS
            : logs.RetentionDays.ONE_MONTH,
          removalPolicy: isProd(config) ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
        }),
      ),
      trafficType: ec2.FlowLogTrafficType.REJECT,
    });

    this.albSecurityGroup = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
      vpc: this.vpc,
      description: 'Public ALB: HTTPS in, api tasks out',
      allowAllOutbound: false,
    });
    this.albSecurityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
    this.albSecurityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP, redirected');

    this.apiSecurityGroup = new ec2.SecurityGroup(this, 'ApiSecurityGroup', {
      vpc: this.vpc,
      description: 'api tasks: ALB in, internet egress via NAT',
    });
    this.apiSecurityGroup.addIngressRule(
      this.albSecurityGroup,
      ec2.Port.tcp(API_PORT),
      'ALB to api',
    );
    this.albSecurityGroup.addEgressRule(
      this.apiSecurityGroup,
      ec2.Port.tcp(API_PORT),
      'ALB to api',
    );

    this.workerSecurityGroup = new ec2.SecurityGroup(this, 'WorkerSecurityGroup', {
      vpc: this.vpc,
      description: 'worker tasks: no inbound, internet egress via NAT',
    });

    this.dbSecurityGroup = new ec2.SecurityGroup(this, 'DbSecurityGroup', {
      vpc: this.vpc,
      description: 'Postgres: api and worker only',
      allowAllOutbound: false,
    });
    this.dbSecurityGroup.addIngressRule(
      this.apiSecurityGroup,
      ec2.Port.tcp(DB_PORT),
      'api to Postgres',
    );
    this.dbSecurityGroup.addIngressRule(
      this.workerSecurityGroup,
      ec2.Port.tcp(DB_PORT),
      'worker to Postgres',
    );
  }

  /**
   * Named explicitly: letting CDK discover AZs needs an AWS lookup, which would
   * make `synth` require credentials. us-east-1a/b exist in every account.
   */
  override get availabilityZones(): string[] {
    return this.zones;
  }
}
