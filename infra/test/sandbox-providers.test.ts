import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../lib/config.js';
import { createInfra } from '../lib/infra.js';

type Json = Record<string, unknown>;

const REAL_CERT =
  'arn:aws:acm:us-east-1:111111111111:certificate/11111111-1111-1111-1111-111111111111';

const DOCUSIGN = [
  ['DOCUSIGN_INTEGRATION_KEY', 'docusign-integration-key'],
  ['DOCUSIGN_USER_ID', 'docusign-user-id'],
  ['DOCUSIGN_ACCOUNT_ID', 'docusign-account-id'],
  ['DOCUSIGN_PRIVATE_KEY', 'docusign-private-key'],
  ['DOCUSIGN_HMAC_KEY', 'docusign-hmac-key'],
] as const;
const STRIPE = [
  ['STRIPE_SECRET_KEY', 'stripe-secret-key'],
  ['STRIPE_WEBHOOK_SECRET', 'stripe-webhook-secret'],
] as const;

function synth(context: Record<string, unknown>) {
  const app = new App();
  const stacks = createInfra(
    app,
    loadConfig((key) => context[key]),
  );
  return { data: Template.fromStack(stacks.data), services: Template.fromStack(stacks.services) };
}

function containers(services: Template): Json[] {
  return Object.values(services.findResources('AWS::ECS::TaskDefinition'))
    .flatMap((t) => (t['Properties'] as Json)['ContainerDefinitions'] as Json[])
    .filter((c) => c['Name'] === 'api' || c['Name'] === 'worker');
}

describe('the DocuSign and Stripe Identity sandbox secrets', () => {
  it('makes no sandbox secrets or grants while both providers are the fake', () => {
    const { data, services } = synth({ stage: 'staging' });
    const names = Object.values(data.findResources('AWS::SecretsManager::Secret')).map(
      (s) => (s['Properties'] as Json)['Name'],
    );
    expect(names.join(' ')).not.toMatch(/docusign|stripe|persona/);
    expect(JSON.stringify(services.toJSON())).not.toContain('provider-state/');
  });

  it('creates each key as a REPLACE_ME placeholder and wires it to the api and worker', () => {
    const { data, services } = synth({
      stage: 'staging',
      esignProvider: 'docusign',
      identityProvider: 'stripe_identity',
    });
    for (const [, name] of [...DOCUSIGN, ...STRIPE]) {
      data.hasResourceProperties('AWS::SecretsManager::Secret', {
        Name: `aptura/staging/${name}`,
        SecretString: 'REPLACE_ME',
      });
    }
    const found = containers(services);
    expect(found.map((c) => c['Name']).sort()).toEqual(['api', 'worker']);
    for (const container of found) {
      const secrets = (container['Secrets'] as Json[]).map((s) => s['Name']);
      for (const [env] of [...DOCUSIGN, ...STRIPE]) expect(secrets).toContain(env);
      const plain = Object.fromEntries(
        (container['Environment'] as Json[]).map((e) => [e['Name'], e['Value']]),
      );
      expect(plain).toMatchObject({
        ESIGN_PROVIDER: 'docusign',
        IDENTITY_PROVIDER: 'stripe_identity',
        DOCUSIGN_BASE_URI: 'https://demo.docusign.net',
      });
      // Never a value in plain environment.
      expect(
        Object.keys(plain).filter((k) => /DOCUSIGN_(?!BASE_URI)|STRIPE_|PERSONA_/.test(k)),
      ).toEqual([]);
    }
    expect(JSON.stringify(services.toJSON())).toContain('provider-state/*');
  });

  it('keeps the synth small: both providers add under 16 KB of template', () => {
    const size = (context: Record<string, unknown>) => {
      const { data, services } = synth(context);
      return JSON.stringify(data.toJSON()).length + JSON.stringify(services.toJSON()).length;
    };
    const added =
      size({ stage: 'staging', esignProvider: 'docusign', identityProvider: 'stripe_identity' }) -
      size({ stage: 'staging' });
    expect(added).toBeGreaterThan(0);
    expect(added).toBeLessThan(16 * 1024);
  });

  it('wires only the selected provider', () => {
    const { data } = synth({ stage: 'staging', identityProvider: 'stripe_identity' });
    const names = Object.values(data.findResources('AWS::SecretsManager::Secret')).map(String);
    expect(JSON.stringify(names)).not.toContain('docusign');
    data.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'aptura/staging/stripe-secret-key',
    });
  });

  it('refuses the sandbox providers in prod', () => {
    const prod = {
      stage: 'prod',
      expertDomain: 'experts.aptura.test',
      opsDomain: 'ops.aptura.test',
      apiDomain: 'api-origin.aptura.test',
      emailDomain: 'aptura.test',
      albCertificateArn: REAL_CERT,
      cloudfrontCertificateArn: REAL_CERT,
      opsAllowedCidrs: ['198.51.100.0/24'],
    };
    expect(() => synth({ ...prod, esignProvider: 'docusign' })).toThrow(/sandbox/);
    expect(() => synth({ ...prod, identityProvider: 'stripe_identity' })).toThrow(/sandbox/);
  });
});
