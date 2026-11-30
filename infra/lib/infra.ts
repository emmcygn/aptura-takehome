import { Tags, type App, type Environment } from 'aws-cdk-lib';
import type { InfraConfig } from './config.js';
import { DataStack } from './data-stack.js';
import { NetworkStack } from './network-stack.js';
import { ServicesStack } from './services-stack.js';
import { WebStack } from './web-stack.js';

export interface InfraStacks {
  network: NetworkStack;
  data: DataStack;
  services: ServicesStack;
  web: WebStack;
}

/** Wires the four stacks together. Used by `bin/app.ts` and by the tests. */
export function createInfra(app: App, config: InfraConfig): InfraStacks {
  // Explicit env keeps synth offline: no account or region lookups.
  const env: Environment = { account: config.account, region: config.region };
  const name = (suffix: string): string => `aptura-${config.stage}-${suffix}`;
  const common = { env, config, terminationProtection: config.stage === 'prod' } as const;

  const network = new NetworkStack(app, name('network'), common);
  const data = new DataStack(app, name('data'), { ...common, network });
  const services = new ServicesStack(app, name('services'), { ...common, network, data });
  const web = new WebStack(app, name('web'), { ...common, data });

  Tags.of(app).add('project', 'aptura');
  Tags.of(app).add('stage', config.stage);
  return { network, data, services, web };
}
