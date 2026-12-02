import { App } from 'aws-cdk-lib';
import { createDemoStack } from '../lib/demo/stack.js';

// Writes the live demo template for `infra/demo/scripts/live.sh`. It never calls AWS.
// The GitHub deploy path uses bin/demo.ts and its release gates instead.
const [outdir, ...extra] = process.argv.slice(2);
if (outdir === undefined || extra.length > 0) {
  console.error('Usage: demo-live.ts <output-folder>');
  process.exitCode = 1;
} else {
  const app = new App({ outdir, analyticsReporting: false });
  createDemoStack(app);
  app.synth();
}
