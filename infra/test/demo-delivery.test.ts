import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { githubBlockers } from '../lib/demo/github-gate.js';
import { planBlockers } from '../lib/demo/plan-gate.js';

type Json = Record<string, unknown>;
const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

describe('bootstrap template', () => {
  const source = read('infra/demo/bootstrap.template.json');
  const template = JSON.parse(source) as {
    Resources: Record<string, Json>;
    Parameters: Record<string, Json>;
  };
  const role = (name: string) => template.Resources[name]?.['Properties'] as Json;
  const statements = (name: string) =>
    (role(name)['Policies'] as Json[]).flatMap(
      (policy) => (policy['PolicyDocument'] as Json)['Statement'] as Json[],
    );

  it('creates only the sign-in provider, roles, boundary and image repositories', () => {
    const types = Object.values(template.Resources).map((item) => String(item['Type']));
    expect(types.sort()).toEqual([
      'AWS::ECR::Repository',
      'AWS::ECR::Repository',
      'AWS::IAM::ManagedPolicy',
      'AWS::IAM::OIDCProvider',
      'AWS::IAM::Role',
      'AWS::IAM::Role',
      'AWS::IAM::Role',
    ]);
    expect(source).not.toMatch(/(?<!\d)\d{12}(?!\d)/);
    expect(source).not.toMatch(/AdministratorAccess|PowerUserAccess|ManagedPolicyArns/);
    expect(source.length).toBeLessThan(51_200);
  });

  it('reuses an existing provider, and never deletes one it made', () => {
    expect(template.Resources['GitHubProvider']).toMatchObject({
      Condition: 'CreateProvider',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
  });

  it.each([
    ['PlanRole', 'demo-plan'],
    ['DeployRole', 'demo'],
  ])('%s trusts only this repo, main, workflow and the %s environment', (name, environment) => {
    const trust = (role(name)['AssumeRolePolicyDocument'] as Json)['Statement'] as Json[];
    expect(trust).toHaveLength(1);
    expect(trust[0]?.['Action']).toBe('sts:AssumeRoleWithWebIdentity');
    const condition = trust[0]?.['Condition'] as Json;
    expect(Object.keys(condition)).toEqual(['StringEquals']);
    const claims = condition['StringEquals'] as Json;
    const key = (claim: string) => claims[`token.actions.githubusercontent.com:${claim}`];
    expect(key('aud')).toBe('sts.amazonaws.com');
    expect(key('ref')).toBe('refs/heads/main');
    expect(key('environment')).toBe(environment);
    expect(key('repository_id')).toEqual({ Ref: 'GitHubRepositoryId' });
    expect(key('repository_owner_id')).toEqual({ Ref: 'GitHubOwnerId' });
    expect(key('workflow')).toBe('deploy-demo');
    expect(JSON.stringify(key('sub'))).toContain(`:environment:${environment}`);
    expect(JSON.stringify(claims)).not.toContain('*');
  });

  it('splits planning from deploying', () => {
    const actions = (name: string) =>
      statements(name).flatMap((item) => list(item['Action']).map(String));
    expect(actions('PlanRole')).toContain('cloudformation:CreateChangeSet');
    expect(actions('PlanRole')).not.toContain('cloudformation:ExecuteChangeSet');
    expect(actions('DeployRole')).toContain('cloudformation:ExecuteChangeSet');
    for (const name of ['cloudformation:CreateChangeSet', 'iam:PassRole', 'ecr:PutImage']) {
      expect(actions('DeployRole')).not.toContain(name);
    }
    const send = statements('DeployRole').filter((item) =>
      list(item['Action']).includes('ssm:SendCommand'),
    );
    expect(JSON.stringify(send)).toContain('document/aptura-demo-release');
    expect(JSON.stringify(send)).toContain('ssm:resourceTag/project');
    for (const name of ['PlanRole', 'DeployRole', 'CloudFormationRole']) {
      for (const action of actions(name)) {
        expect(action).not.toMatch(/\*$/);
        expect(action).not.toMatch(
          /^(rds|ecs|eks|elasticloadbalancing|wafv2|route53|organizations|aws-portal|account):/,
        );
      }
      expect(actions(name)).not.toContain('ec2:CreateNatGateway');
      expect(actions(name)).not.toContain('iam:CreateUser');
      expect(actions(name)).not.toContain('iam:CreateAccessKey');
    }
  });

  it('makes CloudFormation put the boundary on every role, and never remove it', () => {
    const create = statements('CloudFormationRole').filter((item) =>
      list(item['Action']).some((action) =>
        ['iam:CreateRole', 'iam:PutRolePolicy'].includes(String(action)),
      ),
    );
    expect(create.length).toBeGreaterThan(0);
    for (const item of create) {
      expect(JSON.stringify(item['Condition'])).toContain('iam:PermissionsBoundary');
      expect(JSON.stringify(item['Resource'])).toContain('role/aptura-demo-app-');
    }
    expect(JSON.stringify(statements('CloudFormationRole'))).not.toContain(
      'iam:DeleteRolePermissionsBoundary',
    );
  });
});

describe('deploy workflow', () => {
  const source = read('.github/workflows/deploy-demo.yml');
  const jobs = Object.fromEntries(
    source
      .split('\njobs:\n')[1]
      ?.split(/\n(?= {2}[a-z]+:\n)/)
      .map((job) => [/^ {2}([a-z]+):/.exec(job)?.[1] ?? '', job]) ?? [],
  );

  it('starts only by hand and never overlaps or cancels a deploy', () => {
    const trigger = /\non:\n([\s\S]*?)\n\S/.exec(source)?.[1] ?? '';
    expect(trigger.match(/^ {2}[a-z_]+:/gm)).toEqual(['  workflow_dispatch:']);
    expect(source).toMatch(
      /\nconcurrency:\n {2}group: deploy-demo\n {2}cancel-in-progress: false\n/,
    );
    expect(source).toMatch(/\npermissions: \{\}\n/);
  });

  it('pins every action and uses no saved AWS key', () => {
    const uses = [...source.matchAll(/uses: (\S+)/g)].map((match) => match[1] ?? '');
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
    expect(source).not.toMatch(/AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|pull_request_target/);
  });

  it('runs repository code only without AWS access', () => {
    expect(Object.keys(jobs)).toEqual(['gate', 'build', 'plan', 'check', 'deploy']);
    for (const name of ['gate', 'build', 'check']) {
      expect(jobs[name]).not.toContain('id-token');
      expect(jobs[name]).not.toContain('environment:');
    }
    for (const name of ['plan', 'deploy']) {
      expect(jobs[name]).toContain('id-token: write');
      expect(jobs[name]).not.toMatch(/pnpm|npm |docker build|actions\/checkout/);
    }
    expect(jobs['plan']).toContain('environment: demo-plan\n');
    expect(jobs['deploy']).toContain('environment: demo\n');
  });

  it('checks main, the release gates, GitHub protection and CI before anything else', () => {
    const gate = jobs['gate'] ?? '';
    for (const value of [
      "github.ref == 'refs/heads/main'",
      'github.ref_protected',
      'infra/lib/demo/gates.ts',
      'infra/lib/demo/github-gate.ts',
      'environments/demo-plan',
      'actions/workflows/ci.yml/runs',
      'head_sha=$GITHUB_SHA',
    ]) {
      expect(gate).toContain(value);
    }
    expect(jobs['build']).toContain('needs: gate');
    expect(jobs['plan']).toContain('needs: build');
    expect(jobs['check']).toContain('needs: plan');
    expect(jobs['check']).toContain('infra/lib/demo/plan-gate.ts');
    expect(jobs['deploy']).toContain('needs: [plan, check]');
  });

  it('compacts the template and checks its size, because the indented one is too big', () => {
    expect(jobs['build']).toContain('jq -c . "$RUNNER_TEMP/demo-template/');
    expect(jobs['build']).toContain('[[ $(wc -c < release/template.json) -le 51200 ]]');
  });

  it('checks that the server stops 1 to 72 hours from now, before it plans anything', () => {
    const plan = jobs['plan'] ?? '';
    const check = plan.indexOf('(( seconds >= 3600 && seconds <= 259200 ))');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(plan.indexOf('create-change-set --stack-name'));
  });

  it('never puts an expression inside a shell script', () => {
    for (const job of Object.values(jobs)) {
      const scripts = job.split(/\n {6}- /).map((step) => step.split(/\n {8}run: /)[1] ?? '');
      for (const script of scripts) expect(script).not.toContain('${{');
    }
  });
});

describe('GitHub protection check', () => {
  const sha = 'c'.repeat(40);
  const environment = (name: string) => ({
    name,
    can_admins_bypass: false,
    protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }],
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  });
  const policies = { branch_policies: [{ name: 'main', type: 'branch' }] };
  const good = () => ({
    environments: { 'demo-plan': environment('demo-plan'), demo: environment('demo') } as Record<
      string,
      Json
    >,
    policies: { 'demo-plan': policies, demo: policies } as Record<string, Json>,
    runs: {
      workflow_runs: [
        {
          head_sha: sha,
          head_branch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          path: '.github/workflows/ci.yml',
          run_number: 7,
        },
      ] as Json[],
    },
  });

  it('accepts only the full set', () => {
    expect(githubBlockers(good(), sha)).toEqual([]);
  });

  it.each<[string, (value: ReturnType<typeof good>) => void]>([
    ['a missing environment', (v) => delete v.environments['demo']],
    ['no reviewer', (v) => (v.environments['demo']!['protection_rules'] = [])],
    [
      'an empty reviewer list',
      (v) =>
        (v.environments['demo-plan']!['protection_rules'] = [
          { type: 'required_reviewers', reviewers: [] },
        ]),
    ],
    ['admin bypass', (v) => (v.environments['demo']!['can_admins_bypass'] = true)],
    ['an unknown bypass setting', (v) => delete v.environments['demo']!['can_admins_bypass']],
    ['any branch', (v) => (v.environments['demo']!['deployment_branch_policy'] = null)],
    [
      'another branch',
      (v) =>
        (v.policies['demo'] = {
          branch_policies: [
            { name: 'main', type: 'branch' },
            { name: '*', type: 'branch' },
          ],
        }),
    ],
    ['no CI run', (v) => (v.runs.workflow_runs = [])],
    ['CI for another commit', (v) => (v.runs.workflow_runs[0]!['head_sha'] = 'd'.repeat(40))],
    ['CI from a pull request', (v) => (v.runs.workflow_runs[0]!['event'] = 'pull_request')],
    [
      'a newer failed CI run',
      (v) =>
        v.runs.workflow_runs.push({
          ...v.runs.workflow_runs[0],
          run_number: 8,
          conclusion: 'failure',
        }),
    ],
  ])('refuses %s', (_name, change) => {
    const value = good();
    change(value);
    expect(githubBlockers(value, sha)).not.toEqual([]);
  });
});

describe('change set check', () => {
  const change = (Action: string, ResourceType: string, Replacement?: string) => ({
    Type: 'Resource',
    ResourceChange: { Action, ResourceType, LogicalResourceId: 'X', Replacement },
  });
  const plan = (...Changes: unknown[]) => ({
    Status: 'CREATE_COMPLETE',
    ExecutionStatus: 'AVAILABLE',
    StackName: 'aptura-demo-app',
    Changes,
  });

  it('accepts new resources and safe updates', () => {
    expect(
      planBlockers(
        plan(change('Add', 'AWS::EC2::Instance'), change('Modify', 'AWS::S3::Bucket', 'False')),
      ),
    ).toEqual([]);
  });

  it.each([
    ['removal', plan(change('Remove', 'AWS::SQS::Queue'))],
    ['replacement', plan(change('Modify', 'AWS::EC2::Instance', 'True'))],
    ['possible replacement', plan(change('Modify', 'AWS::EC2::Instance', 'Conditional'))],
    ['an import', plan(change('Import', 'AWS::S3::Bucket'))],
    ['an unapproved service', plan(change('Add', 'AWS::EC2::NatGateway'))],
    ['an unknown change', plan({ Type: 'Hook' })],
    ['another stack', { ...plan(), StackName: 'aptura-prod-data' }],
    ['a failed plan', { ...plan(), Status: 'FAILED' }],
    ['a partial list', { ...plan(change('Add', 'AWS::S3::Bucket')), NextToken: 'more' }],
  ])('refuses %s', (_name, value) => {
    expect(planBlockers(value)).not.toEqual([]);
  });
});

describe('operator scripts', () => {
  const scripts = join(root, 'infra/demo/scripts');
  function run(name: string, args: string[], input: string, aws: string, inTerminal = true) {
    const dir = mkdtempSync(join(tmpdir(), 'aptura-demo-ops-'));
    try {
      mkdirSync(join(dir, 'bin'));
      writeFileSync(
        join(dir, 'bin/aws'),
        `#!/bin/bash\necho "$*" >> "${dir}/calls"\ncase "$*" in\n${aws}\nesac\n`,
        { mode: 0o755 },
      );
      // A real pseudo-terminal, because the scripts have no way to skip it.
      // It reads until the script exits, and stops it after ten seconds.
      const terminal = `
import os, pty, signal, sys
answers = sys.stdin.buffer.read()
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
signal.signal(signal.SIGALRM, lambda *_: os.kill(pid, signal.SIGKILL))
signal.alarm(10)
os.write(fd, answers)
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    sys.stdout.buffer.write(chunk)
_, status = os.waitpid(pid, 0)
sys.stdout.flush()
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 99)
`;
      const command = ['/bin/bash', join(scripts, name), ...args];
      const result = spawnSync(
        inTerminal ? 'python3' : '/bin/bash',
        inTerminal ? ['-I', '-c', terminal, ...command] : command.slice(1),
        {
          encoding: 'utf8',
          input,
          timeout: 15_000,
          env: {
            PATH: `${dir}/bin:${dirname(process.execPath)}:/usr/bin:/bin`,
            APTURA_TEST_INPUT: 'stdin',
          },
        },
      );
      const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '';
      return { status: result.status, output: result.stdout + result.stderr, calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const account = '1'.repeat(12);
  const identity = `"sts get-caller-identity"*) echo ${account};;`;
  const changes = /create-|delete-|execute-|put-|update-|modify-|\bs3 rm\b|batch-delete/;

  it('bootstrap refuses while any release gate is closed, before it calls AWS', () => {
    const result = run('bootstrap.sh', ['us-east-1'], '', identity);
    expect(result).toMatchObject({ calls: '' });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('blocked: securityReview');
  });

  it.each(['bootstrap.sh', 'status.sh', 'destroy.sh'])('%s never reads credentials', (name) => {
    const source = readFileSync(join(scripts, name), 'utf8');
    expect(source).not.toMatch(
      /\.aws|AWS_SECRET|AWS_SESSION_TOKEN|AWS_ACCESS_KEY|export-credentials|get-session-token|set -x/,
    );
    expect(source).not.toMatch(/get-secret-value/);
  });

  it.each(['status.sh', 'destroy.sh'])('%s refuses a bad region before it calls AWS', (name) => {
    const result = run(name, ['us-east-1; id'], '', identity);
    expect(result).toMatchObject({ status: 2, calls: '' });
  });

  it.each(['status.sh', 'destroy.sh'])('%s refuses an account that was not typed', (name) => {
    const result = run(name, ['us-east-1'], `${'2'.repeat(12)}\n`, identity);
    expect(result.status).toBe(3);
    expect(result.calls.trim().split('\n')).toHaveLength(1);
  });

  it.each(['status.sh', 'destroy.sh'])('%s refuses to run without a terminal', (name) => {
    const result = run(name, ['us-east-1'], `${account}\nus-east-1\n`, identity, false);
    expect(result).toMatchObject({ status: 2, calls: '' });
  });

  it('status only reads', () => {
    const result = run(
      'status.sh',
      ['us-east-1'],
      `${account}\nus-east-1\n`,
      `${identity}\n*) echo none;;`,
    );
    expect(result.status).toBe(0);
    expect(result.calls).not.toMatch(changes);
  });

  it('destroy refuses a stack without the demo tag', () => {
    const result = run(
      'destroy.sh',
      ['us-east-1'],
      `${account}\nus-east-1\n`,
      `${identity}\n*describe-stacks*) echo '{"Stacks":[{"Tags":[]}]}';;`,
    );
    expect(result.status).toBe(4);
    expect(result.calls).not.toMatch(changes);
  });

  it('destroy lists everything, then changes nothing without the exact phrase', () => {
    const result = run(
      'destroy.sh',
      ['us-east-1'],
      `${account}\nus-east-1\nyes\n`,
      `${identity}
*describe-stacks*) echo '{"Stacks":[{"StackId":"id","Tags":[{"Key":"project","Value":"aptura-demo"}]}]}';;
*list-stack-resources*) echo '{"StackResourceSummaries":[{"ResourceType":"AWS::S3::Bucket","LogicalResourceId":"Uploads","PhysicalResourceId":"bucket-one"}]}';;
*get-bucket-tagging*) echo '{"TagSet":[{"Key":"project","Value":"aptura-demo"}]}';;`,
    );
    expect(result.output).toContain('bucket-one');
    expect(result.status).toBe(5);
    expect(result.calls).not.toMatch(changes);
  });
});

describe('demo banner', () => {
  it('adds the warning and a no-index tag outside the app root, once', async () => {
    const { addDemoBanner, DEMO_BANNER_TEXT } = await import('../lib/demo/banner.js');
    const page =
      '<!doctype html><html><head><title>x</title></head><body><div id="root"></div></body></html>';
    const result = addDemoBanner(page);
    expect(result).toContain(DEMO_BANNER_TEXT);
    expect(result).toContain('<meta name="robots" content="noindex">');
    expect(result.indexOf(DEMO_BANNER_TEXT)).toBeLessThan(result.indexOf('id="root"'));
    expect(() => addDemoBanner(result)).toThrow();
    expect(() => addDemoBanner('<div>no page</div>')).toThrow();
  });

  it('adds a safe, high-contrast link to the other site', async () => {
    const { addDemoBanner } = await import('../lib/demo/banner.js');
    const page = '<html><head></head><body><div id="root"></div></body></html>';
    const result = addDemoBanner(page, { url: 'https://ops.example/path?a=1&b=2', label: 'ops' });
    expect(result).toContain('Aptura ops team?');
    expect(result).toContain('Sign in on the ops site');
    expect(result).toContain('href="https://ops.example/path?a=1&amp;b=2"');
    expect(result).toContain('color:#fff;text-decoration:underline');
    expect(() => addDemoBanner(page, { url: 'http://ops.example', label: 'ops' })).toThrow(/https/);
  });
});

describe('live deploy script', () => {
  const script = join(root, 'infra/demo/scripts/live.sh');
  const account = '1'.repeat(12);
  function live(args: string[], aws = '') {
    const dir = mkdtempSync(join(tmpdir(), 'aptura-demo-live-'));
    try {
      mkdirSync(join(dir, 'bin'));
      writeFileSync(
        join(dir, 'bin/aws'),
        `#!/bin/bash\necho "$*" >> "${dir}/calls"\ncase "$*" in\n"sts get-caller-identity"*) echo ${account};;\n${aws}\nesac\n`,
        { mode: 0o755 },
      );
      for (const name of ['docker', 'curl', 'lockf']) {
        writeFileSync(
          join(dir, 'bin', name),
          `#!/bin/bash\necho "${name} $*" >> "${dir}/calls"\n`,
          {
            mode: 0o755,
          },
        );
      }
      const result = spawnSync('/bin/bash', [script, ...args], {
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          PATH: `${dir}/bin:${dirname(process.execPath)}:/usr/bin:/bin`,
          APTURA_LOCK_DIR: join(dir, 'no-lock'),
          AWS_CONFIG_FILE: '/dev/null',
          AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
          AWS_EC2_METADATA_DISABLED: 'true',
        },
      });
      const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '';
      return { status: result.status, output: result.stdout + result.stderr, calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const changes = /create-|delete-|execute-|put-|update-|modify-|stop-instances|\bs3 rm\b/;

  it('estimates 48 hours under $8 without calling AWS', () => {
    const result = live(['estimate', '--region', 'us-east-1']);
    expect(result).toMatchObject({ status: 0, calls: '' });
    const total = /Estimated total for 48 hours:\s+\$(\d+\.\d+)/.exec(result.output)?.[1];
    expect(Number(total)).toBeGreaterThan(5);
    expect(Number(total)).toBeLessThanOrEqual(8);
  });

  it.each([['us-east-1; id'], ['eu-west-2']])('refuses region %s before calling AWS', (region) => {
    expect(live(['status', '--region', region])).toMatchObject({ status: 2, calls: '' });
  });

  it.each([
    'budget',
    'access',
    'deploy',
    'update',
    'images',
    'release',
    'seed',
    'sites',
    'teardown',
  ])('%s changes nothing without its exact phrase', (command) => {
    const result = live([command, '--region', 'us-east-1', '--confirm', 'yes']);
    expect(result).toMatchObject({ status: 5, calls: '' });
  });

  const tagged = `*"describe-stacks --stack-name aptura-demo-app --query Stacks[0].Tags"*) echo '[{"Key":"project","Value":"aptura-demo"}]';;
*"describe-stacks --stack-name aptura-demo-app --query Stacks[0].StackId"*) echo stack-id;;
*describe-stacks*) echo '{}';;
*list-stack-resources*) echo '{"StackResourceSummaries":[{"ResourceType":"AWS::EC2::Instance","PhysicalResourceId":"i-0abc"},{"ResourceType":"AWS::S3::Bucket","PhysicalResourceId":"bucket-one"}]}';;`;
  const confirm = ['--confirm', 'delete aptura-demo-app and all its data'];

  it('update refuses a replacement outside the routing resources and deletes its change set', () => {
    const result = live(
      ['update', '--region', 'us-east-1', '--confirm', 'update aptura-demo-app'],
      `*"--query Stacks[0].Tags"*) echo '[{"Key":"project","Value":"aptura-demo"}]';;
*"describe-change-set"*"--output json"*) echo '{"Changes":[{"ResourceChange":{"Action":"Modify","Replacement":"True","ResourceType":"AWS::EC2::Instance","LogicalResourceId":"Server"}}]}';;
*describe-change-set*) echo ready;;`,
    );
    expect(result.status).toBe(7);
    expect(result.output).toContain('AWS::EC2::Instance');
    expect(result.calls).toContain('cloudformation delete-change-set');
    expect(result.calls).not.toContain('cloudformation execute-change-set');
    expect(result.calls).toContain('ParameterKey=InstanceType,UsePreviousValue=true');
    expect(result.calls).toContain('ParameterKey=StopAt,UsePreviousValue=true');
  });

  const update = (changes: object[]) =>
    live(
      ['update', '--region', 'us-east-1', '--confirm', 'update aptura-demo-app'],
      `*"--query Stacks[0].Tags"*) echo '[{"Key":"project","Value":"aptura-demo"}]';;
*"describe-change-set"*"--output json"*) echo '${JSON.stringify({ Changes: changes })}';;
*describe-change-set*) echo ready;;`,
    );
  const change = (
    LogicalResourceId: string,
    ResourceType: string,
    Replacement: string,
    Details: object[],
    Action = 'Modify',
  ) => ({ ResourceChange: { Action, Replacement, ResourceType, LogicalResourceId, Details } });

  it('update refuses a direct change that could recreate another resource', () => {
    const result = update([
      change('ReleaseDocument', 'AWS::SSM::Document', 'Conditional', [
        {
          Evaluation: 'Static',
          ChangeSource: 'DirectModification',
          Target: { Attribute: 'Properties', Name: 'Content', RequiresRecreation: 'Conditionally' },
        },
      ]),
    ]);
    expect(result.status).toBe(7);
    expect(result.calls).not.toContain('cloudformation execute-change-set');
  });

  it('update refuses removing anything but the reviewer store', () => {
    const result = update([change('Backups', 'AWS::S3::Bucket', '', [], 'Remove')]);
    expect(result.status).toBe(7);
    expect(result.calls).not.toContain('cloudformation execute-change-set');
  });

  it('update applies the site-login removal with its dynamic re-checks', () => {
    const ripple = {
      Evaluation: 'Dynamic',
      ChangeSource: 'ResourceAttribute',
      Target: { Attribute: 'Properties', Name: 'Content', RequiresRecreation: 'Conditionally' },
    };
    const result = update([
      change('AccessCheck', 'AWS::CloudFront::Function', 'False', [
        {
          Evaluation: 'Static',
          ChangeSource: 'DirectModification',
          Target: { Attribute: 'Properties', Name: 'FunctionCode', RequiresRecreation: 'Never' },
        },
      ]),
      change('Reviewers', 'AWS::CloudFront::KeyValueStore', '', [], 'Remove'),
      change('ReleaseDocument', 'AWS::SSM::Document', 'Conditional', [ripple]),
      change('ExpertDistribution', 'AWS::CloudFront::Distribution', 'False', [
        { ...ripple, Target: { ...ripple.Target, RequiresRecreation: 'Never' } },
      ]),
    ]);
    expect(result.status).toBe(0);
    expect(result.calls).toContain('cloudformation execute-change-set');
  });

  it('teardown refuses a stack without the demo tag and changes nothing', () => {
    const result = live(
      ['teardown', '--region', 'us-east-1', ...confirm],
      `*"--query Stacks[0].Tags"*) echo '[]';;\n*describe-stacks*) echo '{}';;`,
    );
    expect(result.status).toBe(4);
    expect(result.calls).not.toMatch(changes);
  });

  it('teardown refuses a bucket without the demo tag before deleting anything', () => {
    const result = live(
      ['teardown', '--region', 'us-east-1', ...confirm],
      `${tagged}\n*get-bucket-tagging*) echo '{"TagSet":[]}';;`,
    );
    expect(result.status).toBe(4);
    expect(result.calls).not.toMatch(/\bs3 rm\b|delete-stack|delete-parameter|delete-budget/);
  });

  it('teardown empties only tagged buckets, then deletes the stack, parameter and budget', () => {
    const result = live(
      ['teardown', '--region', 'us-east-1', ...confirm],
      `${tagged}\n*get-bucket-tagging*) echo '{"TagSet":[{"Key":"project","Value":"aptura-demo"}]}';;`,
    );
    expect(result.status).toBe(0);
    const steps = [
      'ec2 stop-instances --instance-ids i-0abc',
      'ec2 modify-instance-attribute --instance-id i-0abc --no-disable-api-termination',
      's3 rm --only-show-errors --recursive s3://bucket-one',
      'cloudformation delete-stack --stack-name stack-id',
      'ssm delete-parameter --name /aptura-demo/seed-password',
      'budgets delete-budget',
    ];
    const at = steps.map((step) => result.calls.indexOf(step));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(result.output).not.toContain(account);
  });

  it('never prints the account number or reads credentials', () => {
    const source = readFileSync(script, 'utf8');
    expect(source).not.toMatch(/\.aws\/|AWS_SECRET|AWS_SESSION_TOKEN|AWS_ACCESS_KEY|set -x/);
    expect(source).not.toMatch(/echo[^\n]*\$account/);
    const result = live(['check', '--region', 'us-east-1'], '*) echo none;;');
    expect(result.output).not.toContain(account);
  });

  it('keeps the local sign-in and deploy files out of git', () => {
    const ignore = readFileSync(join(root, 'infra/demo/.gitignore'), 'utf8');
    for (const name of ['.demo-access.local.md', '.demo-deploy.local', '.demo-images.local']) {
      expect(ignore).toContain(`/${name}`);
    }
  });
});
