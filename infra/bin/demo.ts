import { App } from 'aws-cdk-lib';
import { fileURLToPath } from 'node:url';
import { releaseBlockers } from '../lib/demo/gates.js';
import { createDemoStack } from '../lib/demo/stack.js';

// Writes the demo template to a folder. It has no lookups or assets and never calls AWS.
const [outdir, ...extra] = process.argv.slice(2);
const blockers = releaseBlockers(fileURLToPath(new URL('../../', import.meta.url)));
if (outdir === undefined || extra.length > 0) {
  console.error('Usage: demo.ts <output-folder>');
  process.exitCode = 1;
} else if (blockers.length > 0) {
  console.error(`Demo deployment is blocked:\n  ${blockers.join('\n  ')}`);
  process.exitCode = 1;
} else {
  const app = new App({ outdir, analyticsReporting: false });
  // The gated GitHub path retains its documented reviewer login.
  createDemoStack(app, { siteLogin: true });
  app.synth();
}
