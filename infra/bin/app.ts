import { App } from 'aws-cdk-lib';
import { loadConfig } from '../lib/config.js';
import { createInfra } from '../lib/infra.js';

const app = new App();
createInfra(
  app,
  loadConfig((key) => app.node.tryGetContext(key) as unknown),
);
app.synth();
