import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Every resource type the demo stack may contain. Its test compares this with the stack. */
export const ALLOWED_TYPES: ReadonlySet<string> = new Set([
  'AWS::CloudFront::Distribution',
  'AWS::CloudFront::Function',
  'AWS::CloudFront::KeyValueStore',
  'AWS::CloudFront::OriginAccessControl',
  'AWS::CloudFront::VpcOrigin',
  'AWS::EC2::EIP',
  'AWS::EC2::Instance',
  'AWS::EC2::InternetGateway',
  'AWS::EC2::LaunchTemplate',
  'AWS::EC2::NatGateway',
  'AWS::EC2::Route',
  'AWS::EC2::RouteTable',
  'AWS::EC2::SecurityGroup',
  'AWS::EC2::Subnet',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::VPC',
  'AWS::EC2::VPCEndpoint',
  'AWS::EC2::VPCGatewayAttachment',
  'AWS::ECR::Repository',
  'AWS::IAM::InstanceProfile',
  'AWS::IAM::Role',
  'AWS::S3::Bucket',
  'AWS::S3::BucketPolicy',
  'AWS::SQS::Queue',
  'AWS::SQS::QueuePolicy',
  'AWS::SSM::Document',
  'AWS::Scheduler::Schedule',
]);

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null ? (value as Json) : {};

/** Checks a change set. CI may add resources or update them in place, and nothing else. */
export function planBlockers(value: unknown): string[] {
  const plan = object(value);
  const blockers: string[] = [];
  if (plan['StackName'] !== 'aptura-demo-app') blockers.push('wrong stack');
  if (plan['Status'] !== 'CREATE_COMPLETE' || plan['ExecutionStatus'] !== 'AVAILABLE') {
    blockers.push('the change set is not ready');
  }
  if (plan['NextToken'] !== undefined && plan['NextToken'] !== null) {
    blockers.push('the list of changes is incomplete');
  }
  if (!Array.isArray(plan['Changes'])) return [...blockers, 'no list of changes'];
  for (const item of plan['Changes'].map(object)) {
    const change = object(item['ResourceChange']);
    const name = `${String(change['LogicalResourceId'])} (${String(change['ResourceType'])})`;
    const inPlace = change['Action'] === 'Modify' && change['Replacement'] === 'False';
    if (item['Type'] !== 'Resource') blockers.push('unknown kind of change');
    else if (!ALLOWED_TYPES.has(String(change['ResourceType']))) {
      blockers.push(`${name}: this type is not allowed`);
    } else if (change['Action'] !== 'Add' && !inPlace) {
      blockers.push(`${name}: ${String(change['Action'])} could remove or replace it`);
    }
  }
  return blockers;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const blockers = planBlockers(JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8')));
  for (const blocker of blockers) console.error(`blocked: ${blocker}`);
  if (blockers.length > 0) process.exitCode = 1;
}
