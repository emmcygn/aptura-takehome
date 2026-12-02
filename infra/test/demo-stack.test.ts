import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script, createContext } from 'node:vm';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { EDGE_FUNCTION, edgeFunctionCode } from '../lib/demo/edge.js';
import { GATES, releaseBlockers } from '../lib/demo/gates.js';
import { ALLOWED_TYPES } from '../lib/demo/plan-gate.js';
import { createDemoStack, INTERFACE_ENDPOINTS, RETIRED_EGRESS } from '../lib/demo/stack.js';

type Json = Record<string, unknown>;
const root = fileURLToPath(new URL('../../', import.meta.url));
const template = Template.fromStack(createDemoStack(new App()));
const json = template.toJSON() as {
  Resources: Record<string, Json>;
  Parameters: Json;
  Outputs: Json;
};
const text = JSON.stringify(json);
const props = (type: string): Json[] =>
  Object.values(template.findResources(type)).map((item) => item['Properties'] as Json);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

describe('demo stack', () => {
  it('uses only the approved resource types, with no load balancer or database service', () => {
    const types = [...new Set(Object.values(json.Resources).map((item) => String(item['Type'])))];
    expect(types.sort()).toEqual(
      [...ALLOWED_TYPES].filter((type) => type !== 'AWS::CloudFront::KeyValueStore').sort(),
    );
    for (const banned of ['LoadBalancer', 'RDS', 'ECS', 'Lambda']) {
      expect(types.join()).not.toContain(banned);
    }
  });

  it('has no fixed account, assets, bootstrap lookup or default value, and fits inline', () => {
    expect(text).not.toMatch(/(?<!\d)\d{12}(?!\d)/);
    expect(text).not.toContain('cdk-hnb659fds');
    expect(text).not.toContain('BootstrapVersion');
    // The live script compacts the file first. CDK's indented version is too big.
    expect(Buffer.byteLength(text)).toBeLessThan(51_200);
    for (const parameter of Object.values(json.Parameters)) {
      expect(parameter as Json).not.toHaveProperty('Default');
    }
  });

  it('runs one small encrypted private server with IMDSv2, one hop and no surplus CPU charges', () => {
    const [instance, ...others] = props('AWS::EC2::Instance');
    expect(others).toEqual([]);
    expect(instance).toMatchObject({
      DisableApiTermination: true,
      InstanceInitiatedShutdownBehavior: 'stop',
      Monitoring: false,
    });
    expect(instance).not.toHaveProperty('KeyName');
    expect(instance).not.toHaveProperty('NetworkInterfaces');
    expect(list(instance?.['BlockDeviceMappings'])).toEqual([
      expect.objectContaining({
        Ebs: expect.objectContaining({
          Encrypted: true,
          VolumeSize: 20,
          VolumeType: 'gp3',
          DeleteOnTermination: true,
        }) as unknown,
      }),
    ]);
    const [launch] = props('AWS::EC2::LaunchTemplate');
    expect(launch?.['LaunchTemplateData']).toMatchObject({
      MetadataOptions: {
        HttpTokens: 'required',
        HttpPutResponseHopLimit: 1,
        HttpEndpoint: 'enabled',
        InstanceMetadataTags: 'disabled',
      },
    });
    expect(instance?.['CreditSpecification']).toEqual({
      'Fn::If': ['IsT3', { CPUCredits: 'standard' }, { Ref: 'AWS::NoValue' }],
    });
    expect(json.Parameters['InstanceType']).toMatchObject({
      AllowedValues: ['t3.medium', 'c7i-flex.large'],
    });
  });

  it('sends the server out only through one NAT gateway, and gives it no public address', () => {
    const subnets = template.findResources('AWS::EC2::Subnet');
    expect(Object.keys(subnets).sort()).toEqual(['PublicSubnet', 'Subnet']);
    for (const subnet of Object.values(subnets)) {
      expect(subnet['Properties']).toMatchObject({ MapPublicIpOnLaunch: false });
    }
    const routes = template.findResources('AWS::EC2::Route');
    expect(Object.keys(routes).sort()).toEqual(['PublicInternetRoute', 'ServerInternetRoute']);
    // The server's subnet reaches the internet only through the NAT gateway.
    expect(routes['ServerInternetRoute']?.['Properties']).toEqual({
      RouteTableId: { Ref: 'Routes' },
      DestinationCidrBlock: '0.0.0.0/0',
      NatGatewayId: { Ref: 'NatGateway' },
    });
    // Only the NAT gateway's subnet routes to the internet gateway.
    expect(routes['PublicInternetRoute']?.['Properties']).toEqual({
      RouteTableId: { Ref: 'PublicRoutes' },
      DestinationCidrBlock: '0.0.0.0/0',
      GatewayId: { Ref: 'Gateway' },
    });
    template.hasResourceProperties('AWS::EC2::SubnetRouteTableAssociation', {
      SubnetId: { Ref: 'PublicSubnet' },
      RouteTableId: { Ref: 'PublicRoutes' },
    });
    expect(props('AWS::EC2::NatGateway')).toEqual([
      expect.objectContaining({
        SubnetId: { Ref: 'PublicSubnet' },
        AllocationId: { 'Fn::GetAtt': ['NatAddress', 'AllocationId'] },
        ConnectivityType: 'public',
      }),
    ]);
    // The NAT gateway's address is the only one, and nothing attaches an address to the server.
    expect(Object.keys(template.findResources('AWS::EC2::EIP'))).toEqual(['NatAddress']);
    expect(template.findResources('AWS::EC2::EIPAssociation')).toEqual({});
    for (const id of RETIRED_EGRESS) expect(json.Resources).not.toHaveProperty(id);
    const instance = props('AWS::EC2::Instance')[0] ?? {};
    expect(JSON.stringify(instance)).not.toMatch(/AssociatePublicIpAddress"?:\s*true/);
  });

  it('lets the server read the Resend key and redirect address', () => {
    expect(text).toContain('parameter/aptura-demo/resend-api-key');
    expect(text).toContain('parameter/aptura-demo/email-redirect-to');
  });

  it('reaches AWS only through the 7 named endpoints and the free S3 gateway', () => {
    const endpoints = props('AWS::EC2::VPCEndpoint');
    const services = endpoints.map((item) => JSON.stringify(item['ServiceName']));
    expect(endpoints).toHaveLength(INTERFACE_ENDPOINTS.length + 1);
    for (const service of [...INTERFACE_ENDPOINTS, 's3']) {
      expect(services.filter((name) => name.endsWith(`.${service}"]]}`))).toHaveLength(1);
    }
    for (const endpoint of endpoints) {
      if (endpoint['VpcEndpointType'] === 'Gateway') continue;
      expect(endpoint).toMatchObject({ VpcEndpointType: 'Interface', PrivateDnsEnabled: true });
      expect(list(endpoint['SubnetIds'])).toHaveLength(1);
    }
    expect([...INTERFACE_ENDPOINTS]).toEqual([
      'ssm',
      'ssmmessages',
      'ec2messages',
      'ecr.api',
      'ecr.dkr',
      'sqs',
      'sts',
    ]);
  });

  it('lets only CloudFront reach the server, and only the server reach the endpoints', () => {
    const groups = Object.entries(template.findResources('AWS::EC2::SecurityGroup'));
    expect(groups).toHaveLength(2);
    const ingress = (prefix: string) =>
      (groups.find(([id]) => id.startsWith(prefix))?.[1]['Properties'] as Json)[
        'SecurityGroupIngress'
      ];
    expect(ingress('ServerSecurityGroup')).toEqual([
      {
        Description: 'HTTP from CloudFront',
        IpProtocol: 'tcp',
        FromPort: 80,
        ToPort: 80,
        SourcePrefixListId: { Ref: 'CloudFrontPrefixListId' },
      },
    ]);
    expect(ingress('EndpointSecurityGroup')).toEqual([
      expect.objectContaining({
        FromPort: 443,
        ToPort: 443,
        SourceSecurityGroupId: { 'Fn::GetAtt': ['ServerSecurityGroup', 'GroupId'] },
      }),
    ]);
    expect(template.findResources('AWS::EC2::SecurityGroupIngress')).toEqual({});
    const server = groups.find(([id]) => id.startsWith('ServerSecurityGroup'))?.[1][
      'Properties'
    ] as Json;
    expect(server['SecurityGroupEgress']).toEqual([
      expect.objectContaining({
        IpProtocol: 'tcp',
        FromPort: 443,
        ToPort: 443,
        CidrIp: '0.0.0.0/0',
      }),
    ]);
    expect(template.findResources('AWS::EC2::SecurityGroupEgress')).toEqual({});
  });

  it('keeps every bucket private, encrypted and TLS-only, and expires its data', () => {
    const buckets = props('AWS::S3::Bucket');
    expect(buckets).toHaveLength(4);
    for (const bucket of buckets) {
      expect(bucket['PublicAccessBlockConfiguration']).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
      expect(bucket['BucketEncryption']).toBeDefined();
      expect(bucket['LifecycleConfiguration']).toBeDefined();
      expect(bucket).not.toHaveProperty('BucketName');
    }
    const policies = props('AWS::S3::BucketPolicy');
    expect(policies).toHaveLength(4);
    for (const policy of policies) {
      const statements = (policy['PolicyDocument'] as Json)['Statement'] as Json[];
      expect(statements).toContainEqual(
        expect.objectContaining({
          Effect: 'Deny',
          Condition: { Bool: { 'aws:SecureTransport': 'false' } },
        }),
      );
      for (const statement of statements.filter((item) => item['Effect'] === 'Allow')) {
        expect(statement['Principal']).toEqual({ Service: 'cloudfront.amazonaws.com' });
        expect(JSON.stringify(statement['Condition'])).toContain('AWS:SourceArn');
      }
    }
  });

  it('only lets the two sites upload to S3 from a browser', () => {
    const cors = props('AWS::S3::Bucket').filter((item) => 'CorsConfiguration' in item);
    expect(cors).toHaveLength(1);
    const origins = JSON.stringify(cors[0]?.['CorsConfiguration']);
    expect(origins).not.toContain('"*"');
    expect(origins).toContain('ExpertDistribution');
    expect(origins).toContain('OpsDistribution');
  });

  it('sends the API to the private server through one VPC origin, with a fixed site header', () => {
    const [origin, ...others] = props('AWS::CloudFront::VpcOrigin');
    expect(others).toEqual([]);
    expect(origin?.['VpcOriginEndpointConfig']).toMatchObject({
      HTTPPort: 80,
      OriginProtocolPolicy: 'http-only',
    });
    const configs = props('AWS::CloudFront::Distribution').map(
      (item) => item['DistributionConfig'] as Json,
    );
    expect(configs).toHaveLength(2);
    const sites: unknown[] = [];
    for (const config of configs) {
      const all = config['Origins'] as Json[];
      expect(all.filter((item) => 'CustomOriginConfig' in item)).toEqual([]);
      const server = all.filter((item) => 'VpcOriginConfig' in item);
      expect(server).toHaveLength(1);
      expect(server[0]?.['DomainName']).toEqual({ 'Fn::GetAtt': ['Server', 'PrivateDnsName'] });
      const headers = server[0]?.['OriginCustomHeaders'] as Json[];
      expect(headers.map((item) => item['HeaderName'])).toEqual(['X-Aptura-Edge']);
      sites.push(headers[0]?.['HeaderValue']);
      const behaviors = [
        config['DefaultCacheBehavior'] as Json,
        ...(config['CacheBehaviors'] as Json[]),
      ];
      expect(behaviors).toHaveLength(3);
      for (const behavior of behaviors) {
        expect(behavior['ViewerProtocolPolicy']).toBe('https-only');
        expect(behavior['FunctionAssociations']).toEqual([
          expect.objectContaining({ EventType: 'viewer-request' }),
        ]);
      }
    }
    expect(sites.sort()).toEqual(['expert', 'ops']);
  });

  it('defaults the live stack to routing without a site-wide login', () => {
    expect(template.findResources('AWS::CloudFront::KeyValueStore')).toEqual({});
    expect(json.Outputs).not.toHaveProperty('ReviewersArn');
    const [fn] = props('AWS::CloudFront::Function');
    const code = JSON.stringify(fn);
    expect(code).not.toContain('statusCode: 401');
    expect(code).not.toContain('www-authenticate');
    expect(code).not.toContain("cloudfront';");
    expect(code).toContain('delete request.headers.authorization');
    expect(code).toContain("request.uri = '/index.html'");
  });

  it('can retain the documented reviewer login for the GitHub path', () => {
    const gated = Template.fromStack(createDemoStack(new App(), { siteLogin: true }));
    expect(Object.keys(gated.findResources('AWS::CloudFront::KeyValueStore'))).toHaveLength(1);
    const gatedJson = gated.toJSON() as { Outputs: Json };
    expect(gatedJson.Outputs).toHaveProperty('ReviewersArn');
    const [fn] = Object.values(gated.findResources('AWS::CloudFront::Function'));
    const code = JSON.stringify(fn);
    expect(code).toContain('statusCode: 401');
    expect(code).toContain('www-authenticate');
    expect(code).toContain('KeyValueStoreAssociations');
  });

  it('gives each role only its own demo access', () => {
    const roles = template.findResources('AWS::IAM::Role');
    expect(Object.keys(roles)).toHaveLength(5);
    for (const role of Object.values(roles)) {
      const p = role['Properties'] as Json;
      expect(p).not.toHaveProperty('ManagedPolicyArns');
      for (const policy of p['Policies'] as Json[]) {
        for (const statement of (policy['PolicyDocument'] as Json)['Statement'] as Json[]) {
          const actions = list(statement['Action']).map(String);
          expect(actions.filter((action) => action.endsWith('*'))).toEqual([]);
          if (list(statement['Resource']).includes('*')) {
            for (const action of actions) {
              expect(action).toMatch(
                /^(ssmmessages|ec2messages):|^ssm:UpdateInstanceInformation$|^ecr:GetAuthorizationToken$/,
              );
            }
          }
        }
      }
    }
    for (const name of ['ApiRole', 'WorkerRole', 'SeedRole']) {
      const role = JSON.stringify(Object.entries(roles).find(([id]) => id.startsWith(name))?.[1]);
      expect(role).not.toMatch(/secretsmanager:|ecr:|ssm:/);
    }
    const server = JSON.stringify(
      Object.entries(roles).find(([id]) => id.startsWith('ServerRole')),
    );
    expect(server).toContain('parameter/aptura-demo/seed-password');
    expect(server).toContain('parameter/aptura-demo/anthropic-api-key');
  });

  // Swarm B1: signing a contract writes its PDF under document/contracts/.
  it('lets the API write the signed contract PDF, as signing does', () => {
    const roles = template.findResources('AWS::IAM::Role');
    const api = Object.entries(roles).find(([id]) => id.startsWith('ApiRole'))?.[1] as Json;
    const puts = ((api['Properties'] as Json)['Policies'] as Json[])
      .flatMap((policy) => (policy['PolicyDocument'] as Json)['Statement'] as Json[])
      .filter((statement) => list(statement['Action']).includes('s3:PutObject'));
    expect(JSON.stringify(puts)).toContain('/document/contracts/*');
  });

  it('encrypts queues, refuses plain HTTP and sends failed jobs to the dead-letter queue', () => {
    const queues = props('AWS::SQS::Queue');
    expect(queues).toHaveLength(2);
    for (const queue of queues) expect(queue['SqsManagedSseEnabled']).toBe(true);
    expect(queues.filter((item) => 'RedrivePolicy' in item)).toHaveLength(1);
    expect(props('AWS::SQS::QueuePolicy')).toHaveLength(2);
  });

  it('keeps images in three repositories that empty themselves when deleted', () => {
    const repositories = props('AWS::ECR::Repository');
    expect(repositories.map((item) => item['RepositoryName']).sort()).toEqual([
      'aptura-demo/api',
      'aptura-demo/postgres',
      'aptura-demo/worker',
    ]);
    for (const repository of repositories) {
      expect(repository).toMatchObject({ EmptyOnDelete: true, ImageTagMutability: 'IMMUTABLE' });
    }
  });

  it('keeps no AWS logs, tags resources and deletes data only with the stack', () => {
    // Logs stay on the server, where Docker and journald limit them.
    expect(props('AWS::Logs::LogGroup')).toEqual([]);
    const install = readFileSync(join(root, 'infra/demo/host/install.sh'), 'utf8');
    expect(install).toContain('"max-size":"10m","max-file":"3"');
    expect(install).toContain('MaxRetentionSec=3day');
    for (const type of ['AWS::S3::Bucket', 'AWS::EC2::Instance', 'AWS::SQS::Queue']) {
      for (const resource of Object.values(template.findResources(type))) {
        expect(resource['DeletionPolicy'] ?? 'Delete').toBe('Delete');
        expect((resource['Properties'] as Json)['Tags']).toEqual(
          expect.arrayContaining([{ Key: 'project', Value: 'aptura-demo' }]),
        );
      }
    }
  });

  it('schedules one stop for this server only, at a date someone must type', () => {
    const [schedule] = props('AWS::Scheduler::Schedule');
    expect(JSON.stringify(schedule)).toContain('aws-sdk:ec2:stopInstances');
    expect(JSON.stringify(schedule?.['ScheduleExpression'])).toContain('StopAt');
    expect(json.Parameters['StopAt']).not.toHaveProperty('Default');
  });

  it('lets SSM run only a release, rollback or seed with exact image digests', () => {
    const [document] = props('AWS::SSM::Document');
    const content = document?.['Content'] as Json;
    const parameters = content['parameters'] as Record<string, Json>;
    expect(parameters['Action']?.['allowedValues']).toEqual(['release', 'rollback', 'seed']);
    for (const name of ['ApiDigest', 'WorkerDigest', 'PostgresDigest']) {
      expect(parameters[name]?.['allowedPattern']).toBe('^sha256:[0-9a-f]{64}$');
    }
  });
});

describe('demo reset', () => {
  const host = join(root, 'infra/demo/host');
  const current = `sha256:${'a'.repeat(64)}`;
  const encode = (args: unknown) => Buffer.from(JSON.stringify(args)).toString('base64');

  function reset(args: string[], files: Record<string, string> = {}, image = true) {
    const dir = mkdtempSync(join(tmpdir(), 'aptura-demo-reset-'));
    try {
      const state = join(dir, 'state');
      mkdirSync(join(dir, 'bin'));
      mkdirSync(state);
      writeFileSync(
        join(state, 'config.json'),
        JSON.stringify({ apiRepository: 'registry.test/api' }),
      );
      for (const [name, value] of Object.entries(files)) writeFileSync(join(state, name), value);
      const mocks: Record<string, string> = {
        docker: `case "$*" in "image inspect"*) ${image ? 'exit 0' : 'exit 1'};; esac`,
        flock: 'exit 0',
      };
      for (const [name, body] of Object.entries(mocks)) {
        writeFileSync(
          join(dir, 'bin', name),
          `#!/bin/bash\necho "${name} $*" >> "${dir}/calls"\n${body}\n`,
          { mode: 0o755 },
        );
      }
      const result = spawnSync('/bin/bash', [join(host, 'demo-reset.sh'), ...args], {
        encoding: 'utf8',
        env: { PATH: `${dir}/bin:/usr/bin:/bin`, APTURA_STATE: state },
      });
      const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '';
      return { status: result.status, output: result.stdout + result.stderr, calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const ready = {
    current: `${current} ${current}\n`,
    seeded: 'yes\n',
    'app.env': 'NODE_ENV=production\n',
  };

  it('runs demo-reset.js with the running app image and each argument kept whole', () => {
    const result = reset(
      [encode(['--email', 'a b@example.com', '--job', "Ops' job", '--back', '1'])],
      ready,
    );
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toContain(
      `docker run --rm --name aptura-demo-reset --network aptura-demo --memory 512m --cap-drop ALL`,
    );
    expect(result.calls).toContain(
      `registry.test/api@${current} node demo-reset.js --email a b@example.com --job Ops' job --back 1`,
    );
  });

  it.each([
    ['no argument', []],
    ['two arguments', [encode(['--all-demo']), 'x']],
    ['text that is not base64', ['--all-demo; id']],
    ['an empty list', [encode([])]],
    ['a line break', [encode(['--email', 'a@example.com\n--yes'])]],
    ['an object', [encode({ email: 'a@example.com' })]],
  ])('refuses %s before running anything', (_, args) => {
    expect(reset(args, ready)).toMatchObject({ status: 2, calls: '' });
  });

  it('refuses before the demo is released and seeded, or without the running image', () => {
    const args = [encode(['--all-demo'])];
    const early = reset(args, { current: ready.current, 'app.env': ready['app.env'] });
    expect(early.status).toBe(11);
    expect(early.calls).not.toContain('docker');
    const missing = reset(args, ready, false);
    expect(missing.status).toBe(12);
    expect(missing.calls).not.toContain('docker run');
  });
});

describe('edge access check', () => {
  const entry = 'reviewer-abcd1234:correct-horse-battery-staple-000000000000';
  const hash = createHash('sha256').update(entry).digest('hex');
  async function run(uri: string, authorization?: string, method = 'GET') {
    const context = createContext({
      Buffer,
      crypto: { createHash },
      cf: {
        kvs: () => ({
          get: (key: string) =>
            key === 'reviewer-abcd1234' ? Promise.resolve(hash) : Promise.reject(new Error()),
        }),
      },
    });
    const source = EDGE_FUNCTION.replace(/^import .*$/gm, '');
    new Script(`${source}\nglobalThis.run = handler;`).runInContext(context);
    const headers = authorization === undefined ? {} : { authorization: { value: authorization } };
    return (await (context['run'] as (event: unknown) => Promise<unknown>)({
      request: { method, uri, headers },
    })) as Json;
  }
  const basic = (value: string) => `Basic ${Buffer.from(value).toString('base64')}`;

  it.each([
    undefined,
    'Bearer x',
    'Basic !!!',
    basic('reviewer-abcd1234:wrong'),
    basic('reviewer-zzzz9999:correct-horse-battery-staple-000000000000'),
    basic('constructor:x'),
    `Basic ${'A'.repeat(1000)}`,
  ])('refuses %s everywhere', async (value) => {
    for (const uri of ['/', '/assets/app.js', '/api/trpc/auth.me']) {
      expect(await run(uri, value)).toMatchObject({ statusCode: 401 });
    }
  });

  it('removes the credential and only rewrites page paths', async () => {
    for (const [uri, expected] of [
      ['/jobs/a.b', '/index.html'],
      ['/assets/app.js', '/assets/app.js'],
      ['/api/trpc/auth.me', '/api/trpc/auth.me'],
      ['/robots.txt', '/robots.txt'],
    ] as const) {
      const request = await run(uri, basic(entry));
      expect(request['uri']).toBe(expected);
      expect(request['headers']).toEqual({});
    }
  });
});

describe('edge routing without site login', () => {
  async function run(uri: string, method = 'GET') {
    const context = createContext({});
    new Script(`${edgeFunctionCode(false)}\nglobalThis.run = handler;`).runInContext(context);
    return (await (context['run'] as (event: unknown) => Promise<unknown>)({
      request: {
        method,
        uri,
        headers: { authorization: { value: 'Basic cached-browser-value' } },
      },
    })) as Json;
  }

  it('strips authorization and keeps the SPA rewrite without an auth challenge', async () => {
    expect(edgeFunctionCode(false)).not.toMatch(/401|www-authenticate|cf\.kvs|cloudfront/);
    for (const [uri, expected] of [
      ['/sign-in', '/index.html'],
      ['/assets/app.js', '/assets/app.js'],
      ['/api/trpc/auth.me', '/api/trpc/auth.me'],
      ['/favicon.ico', '/favicon.ico'],
    ] as const) {
      const request = await run(uri);
      expect(request['uri']).toBe(expected);
      expect(request['headers']).toEqual({});
    }
  });
});

describe('release gates', () => {
  function fixture(change: (gates: Record<string, unknown>) => void, evidence = true) {
    const dir = mkdtempSync(join(tmpdir(), 'aptura-demo-gates-'));
    const write = (path: string, value: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), value);
    };
    const gates: Record<string, unknown> = Object.fromEntries(
      GATES.map((name) => [name, 'a'.repeat(40)]),
    );
    change(gates);
    write('infra/demo/release-gates.json', JSON.stringify(gates));
    write('packages/config/src/env.ts', evidence ? 'DEMO_DEPLOYMENT_ID: x' : '');
    write(
      'packages/db/migrations/1.sql',
      evidence ? 'CREATE TABLE "application_decision_requests" ()' : '',
    );
    try {
      return releaseBlockers(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('is closed in this repository', () => {
    expect(releaseBlockers(root).length).toBeGreaterThanOrEqual(GATES.length);
  });

  it('opens only with every review commit and the matching code', () => {
    expect(fixture(() => {})).toEqual([]);
    expect(fixture(() => {}, false)).toHaveLength(2);
    expect(fixture((gates) => delete gates['originTls'])).not.toEqual([]);
    expect(fixture((gates) => (gates['originTls'] = null))).not.toEqual([]);
    expect(fixture((gates) => (gates['originTls'] = true))).not.toEqual([]);
    expect(fixture((gates) => (gates['extra'] = 'a'.repeat(40)))).not.toEqual([]);
  });

  it('makes the demo app refuse before it writes a template', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aptura-demo-synth-'));
    try {
      const empty = join(dir, 'empty');
      writeFileSync(empty, '');
      const out = join(dir, 'out');
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'bin/demo.ts', out], {
        cwd: join(root, 'infra'),
        encoding: 'utf8',
        env: {
          PATH: '/usr/bin:/bin',
          AWS_CONFIG_FILE: empty,
          AWS_SHARED_CREDENTIALS_FILE: empty,
          AWS_EC2_METADATA_DISABLED: 'true',
        },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Demo deployment is blocked');
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('server scripts', () => {
  const host = join(root, 'infra/demo/host');
  it.each(['install.sh', 'release.sh', 'credentials.sh', 'reseed.sh', 'demo-reset.sh'])(
    '%s is valid bash',
    (name) => {
      execFileSync('/bin/bash', ['-n', join(host, name)]);
    },
  );

  const older = `sha256:${'a'.repeat(64)}`;
  const next = `sha256:${'b'.repeat(64)}`;
  const pgImage = `sha256:${'c'.repeat(64)}`;
  const seedPassword = 'S'.repeat(40);

  interface Run {
    args?: string[];
    files?: Record<string, string>;
    /** The migration command's body. */
    migrate?: string;
    /** An image that never becomes healthy. */
    broken?: string;
    /** Whether Postgres exists, and whether a leftover volume does. */
    postgres?: boolean;
    volume?: boolean;
    systemId?: string;
    /** The Claude key parameter's value, or null when it's missing. */
    claudeKey?: string | null;
    /** The Resend key and redirect parameters' values, or null when missing. */
    resendKey?: string | null;
    redirect?: string | null;
  }

  function run(options: Run) {
    const dir = mkdtempSync(join(tmpdir(), 'aptura-demo-host-'));
    try {
      const state = join(dir, 'state');
      mkdirSync(join(dir, 'bin'));
      mkdirSync(state);
      const write = (name: string, value: string) => writeFileSync(join(state, name), value);
      write(
        'config.json',
        JSON.stringify({
          region: 'us-east-1',
          expertUrl: 'https://d1.cloudfront.net',
          opsUrl: 'https://d2.cloudfront.net',
          uploadsBucket: 'uploads',
          backupBucket: 'backups',
          queueUrl: 'https://queue.test',
          apiRepository: 'registry.test/api',
          workerRepository: 'registry.test/worker',
          postgresRepository: 'registry.test/postgres',
          seedPasswordParameter: '/aptura-demo/seed-password',
          anthropicKeyParameter: '/aptura-demo/anthropic-api-key',
          resendKeyParameter: '/aptura-demo/resend-api-key',
          emailRedirectParameter: '/aptura-demo/email-redirect-to',
        }),
      );
      for (const [name, value] of Object.entries(options.files ?? {})) write(name, value);
      if (options.postgres ?? false) writeFileSync(join(dir, 'pg-exists'), '');
      const mocks: Record<string, string> = {
        aws: `case "$*" in
  *anthropic-api-key*) ${options.claudeKey == null ? 'echo ParameterNotFound >&2; exit 254' : `echo '${options.claudeKey}'`};;
  *resend-api-key*) ${options.resendKey == null ? 'echo ParameterNotFound >&2; exit 254' : `echo '${options.resendKey}'`};;
  *email-redirect-to*) ${options.redirect == null ? 'echo ParameterNotFound >&2; exit 254' : `echo '${options.redirect}'`};;
  *get-parameter*) echo ${seedPassword};;
  *) echo ok;;
esac`,
        docker: `case "$*" in
  "inspect -f"*) if [ -e "${dir}/unhealthy" ]; then echo unhealthy; else echo healthy; fi;;
  "inspect aptura-demo-postgres") [ -e "${dir}/pg-exists" ];;
  "volume "*) ${(options.volume ?? false) ? 'exit 0' : 'exit 1'};;
  "run "*"--name aptura-demo-postgres"*) touch "${dir}/pg-exists";;
  "exec "*system_identifier*) echo ${options.systemId ?? '123'};;
  "exec -i "*) cat >/dev/null;;
  "run "*demo-seed.js*) cp "${state}/seed.env" "${dir}/seed-env-copy";;
  "run "*migrate.js*) ${options.migrate ?? 'echo \'{"applied":0}\''};;
  "run "*${options.broken ?? 'none'}*) touch "${dir}/unhealthy";;
  "run "*) rm -f "${dir}/unhealthy";;
  "login "*) cat >/dev/null;;
esac`,
        openssl: `echo ${'f'.repeat(64)}`,
        curl: `case "$*" in *"X-Aptura-Edge: expert"*|*"X-Aptura-Edge: ops"*) printf 200;; *) printf 403;; esac`,
        sha256sum: 'cat >/dev/null; echo "0123 -"',
        chown: 'exit 0',
        flock: 'exit 0',
        nginx: 'exit 0',
        sleep: 'exit 0',
        systemctl: 'exit 0',
      };
      for (const [name, body] of Object.entries(mocks)) {
        writeFileSync(
          join(dir, 'bin', name),
          `#!/bin/bash\necho "${name} $*" >> "${dir}/calls"\n${body}\n`,
          { mode: 0o755 },
        );
      }
      writeFileSync(join(dir, 'credentials.sh'), '#!/bin/bash\n', { mode: 0o755 });
      const result = spawnSync(
        '/bin/bash',
        [join(host, 'release.sh'), ...(options.args ?? ['release', next, next, pgImage])],
        {
          encoding: 'utf8',
          env: {
            PATH: `${dir}/bin:/usr/bin:/bin`,
            APTURA_STATE: state,
            APTURA_SCRIPTS: dir,
            APTURA_PROXY_CONFIG: join(dir, 'nginx.conf'),
          },
        },
      );
      const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
      return {
        status: result.status,
        output: result.stdout + result.stderr,
        calls: read(join(dir, 'calls')),
        current: read(join(state, 'current')).trim(),
        previous: read(join(state, 'previous')).trim(),
        approved: read(join(state, 'database-approved')).trim(),
        seeded: existsSync(join(state, 'seeded')),
        leftover: ['seed.env', 'backup.dump'].filter((name) => existsSync(join(state, name))),
        proxy: read(join(dir, 'nginx.conf')),
        env: read(join(state, 'app.env')),
        seedEnv: read(join(dir, 'seed-env-copy')),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const released = {
    'database-approved': '123\n',
    current: `${older} ${older}\n`,
    previous: `${older} ${older}\n`,
    'last-migrations': '1\n',
  };
  const order = (calls: string, steps: string[]) => {
    const at = steps.map((value) => calls.indexOf(value));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  };

  it.each([
    [['release', 'latest', next, pgImage]],
    [['release', next, `${next};id`, pgImage]],
    [['delete', next, next, pgImage]],
    [['release', next, next]],
  ])('refuses unsafe input %j before running anything', (args) => {
    expect(run({ args })).toMatchObject({ status: 2, calls: '' });
  });

  it('creates its own database once, then migrates before the app starts', () => {
    const result = run({});
    expect(result.output).toContain('released, 0 migrations');
    expect(result).toMatchObject({ status: 0, approved: '123', leftover: [] });
    order(result.calls, [
      'docker run -d --name aptura-demo-postgres',
      'psql -q -v ON_ERROR_STOP=1',
      'pg_dump',
      'migrate.js',
      '--name aptura-demo-api',
      '--name aptura-demo-worker',
    ]);
    expect(result.proxy).toContain('map $http_x_aptura_edge $aptura_edge {');
    expect(result.proxy).toContain('proxy_set_header X-Aptura-Edge $aptura_edge;');
    expect(result.proxy).toContain('if ($aptura_edge = "") { return 403; }');
    expect(result.proxy).toContain('listen 80 default_server;');
    expect(result.proxy).not.toMatch(/listen 443|ssl/);
  });

  const claudeKey = 'sk-ant-test-' + 'k'.repeat(30);
  const resendKey = 're_test_' + 'r'.repeat(30);
  const inbox = 'someone@example.com';

  it('switches email to Resend only with both the key and the redirect inbox', () => {
    const without = run({ postgres: true, files: released });
    expect(without.status).toBe(0);
    expect(without.env).not.toMatch(/EMAIL_TRANSPORT|RESEND_API_KEY|EMAIL_REDIRECT_TO/);
    expect(without.env).toContain('\nEMAIL_FROM=demo@example.invalid\n');

    const keyOnly = run({ postgres: true, files: released, resendKey });
    expect(keyOnly.env).not.toMatch(/EMAIL_TRANSPORT|RESEND_API_KEY/);
    expect(keyOnly.output).toContain(
      'no usable Resend key and redirect inbox, so email stays unsent',
    );

    const both = run({ postgres: true, files: released, resendKey, redirect: inbox });
    expect(both.status).toBe(0);
    expect(both.env).toContain('\nEMAIL_TRANSPORT=resend\n');
    expect(both.env).toContain(`\nRESEND_API_KEY=${resendKey}\n`);
    expect(both.env).toContain(`\nEMAIL_REDIRECT_TO=${inbox}\n`);
    expect(both.env).toContain('\nEMAIL_FROM=Aptura demo <onboarding@resend.dev>\n');
    expect(both.output).not.toContain(resendKey);
    expect(both.output).not.toContain(inbox);

    const odd = run({
      postgres: true,
      files: released,
      resendKey: 'bad key\nNODE_ENV=x',
      redirect: inbox,
    });
    expect(odd.env).not.toMatch(/EMAIL_TRANSPORT|bad key/);
    const oddInbox = run({ postgres: true, files: released, resendKey, redirect: 'x\nNODE_ENV=y' });
    expect(oddInbox.env).not.toMatch(/EMAIL_TRANSPORT|NODE_ENV=y/);
  }, 30_000);

  it('keeps the Resend key and redirect out of the seed run', () => {
    const files = { ...released, 'last-migrations': '0\n' };
    const result = run({
      postgres: true,
      files,
      resendKey,
      redirect: inbox,
      args: ['seed', next, next, pgImage],
    });
    expect(result.status).toBe(0);
    expect(result.seedEnv).not.toMatch(/RESEND_API_KEY|EMAIL_TRANSPORT|EMAIL_REDIRECT_TO/);
  });

  it('turns on the claude CV reader, and adds the key only when its parameter exists', () => {
    const without = run({ postgres: true, files: released });
    expect(without.status).toBe(0);
    expect(without.env).toContain('\nCV_PARSING=claude\n');
    expect(without.env).toContain('\nLLM_PROVIDER=fake\n');
    expect(without.env).not.toContain('ANTHROPIC_API_KEY');
    expect(without.output).toContain('CV suggestions use demo mode');

    const keyed = run({ postgres: true, files: released, claudeKey });
    expect(keyed.status).toBe(0);
    expect(keyed.env).toContain(`\nANTHROPIC_API_KEY=${claudeKey}\n`);
    expect(keyed.calls).toContain(
      'aws ssm get-parameter --with-decryption --name /aptura-demo/anthropic-api-key',
    );
    expect(keyed.output).not.toContain(claudeKey);

    const odd = run({ postgres: true, files: released, claudeKey: 'bad key\nNODE_ENV=x' });
    expect(odd.status).toBe(0);
    expect(odd.env).not.toContain('ANTHROPIC_API_KEY');
    expect(odd.env).not.toContain('bad key');
  }, 20_000);

  it('keeps the Claude key out of the seed run', () => {
    const files = { ...released, 'last-migrations': '0\n' };
    const result = run({ postgres: true, files, claudeKey, args: ['seed', next, next, pgImage] });
    expect(result.status).toBe(0);
    expect(result.seedEnv).toContain('CV_PARSING=claude');
    expect(result.seedEnv).not.toContain('ANTHROPIC_API_KEY');
  });

  it('refuses a leftover database volume it did not create', () => {
    const result = run({ volume: true });
    expect(result.status).toBe(10);
    expect(result.calls).not.toContain('docker run');
  });

  it('refuses a database that is not the one it created', () => {
    const result = run({ postgres: true, files: released, systemId: '999' });
    expect(result.status).toBe(10);
    expect(result.calls).not.toMatch(/migrate\.js|--name aptura-demo-api/);
  });

  it('keeps an older release for rollback only after a release works', () => {
    const result = run({ postgres: true, files: released });
    expect(result).toMatchObject({ status: 0, current: `${next} ${next}` });
    expect(result.previous).toBe(`${older} ${older}`);
  });

  it('leaves the app stopped when a migration fails', () => {
    const result = run({ postgres: true, files: released, migrate: 'exit 1' });
    expect(result).toMatchObject({ status: 20, previous: '' });
    expect(result.calls).not.toContain('--name aptura-demo-api');
  });

  it('prints the last 50 lines of a failed migration, with secrets redacted', () => {
    const key = 'sk-ant-test-' + 'q'.repeat(30);
    const secret = 'f'.repeat(64);
    const result = run({
      postgres: true,
      files: released,
      claudeKey: key,
      migrate: [
        'for i in $(seq 1 60); do echo "noise $i"; done',
        `echo "Invalid demo config: CV_PARSING=claude; key ${key}; db postgres://aptura:${secret}@db:5432" >&2`,
        'exit 1',
      ].join('; '),
    });
    expect(result.status).toBe(20);
    expect(result.output).toContain('migrate output (last 50 lines, secrets redacted):');
    expect(result.output).toContain('Invalid demo config: CV_PARSING=claude; key [redacted]');
    expect(result.output).toContain('postgres://[redacted]@db:5432');
    expect(result.output).toMatch(/^noise 12$/m);
    expect(result.output).not.toMatch(/^noise 11$/m);
    expect(result.output).not.toContain(key);
    expect(result.output).not.toContain(secret);
  });

  it('restarts the older app if no migration ran, and forgets the unsafe rollback', () => {
    const result = run({ postgres: true, files: released, broken: next });
    expect(result.status).toBe(21);
    expect(result.output).toContain('older app is running again');
    expect(result.current).toBe(`${older} ${older}`);
    expect(result.previous).toBe('');
  });

  it('stays stopped when the new app fails after a migration', () => {
    const result = run({
      postgres: true,
      files: released,
      broken: next,
      migrate: 'echo \'{"applied":1}\'',
    });
    expect(result.status).toBe(21);
    expect(result.calls).not.toContain(`registry.test/api@${older}`);
  });

  it('refuses an app rollback when the last release changed the database', () => {
    const result = run({
      postgres: true,
      files: released,
      args: ['rollback', next, next, pgImage],
    });
    expect(result.status).toBe(11);
    expect(result.calls).not.toMatch(/docker (run|stop|rm)/);
  });

  it('seeds once, with the password kept off the command line and out of the output', () => {
    const files = { ...released, 'last-migrations': '0\n' };
    const result = run({ postgres: true, files, args: ['seed', next, next, pgImage] });
    expect(result).toMatchObject({ status: 0, seeded: true, leftover: [] });
    expect(result.calls).toContain('node demo-seed.js');
    expect(result.output + result.calls).not.toContain(seedPassword);
    const again = run({
      postgres: true,
      files: { ...files, seeded: 'yes' },
      args: ['seed', next, next, pgImage],
    });
    expect(again.status).toBe(11);
    expect(again.calls).not.toContain('demo-seed.js');
  });

  it('refuses to seed before the app is released', () => {
    const result = run({
      postgres: true,
      files: { 'database-approved': '123\n' },
      args: ['seed', next, next, pgImage],
    });
    expect(result.status).toBe(11);
  });
});
