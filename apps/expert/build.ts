import { parseArgs } from 'node:util';
import { buildRelease } from './release-check.ts';

const { values } = parseArgs({
  options: {
    config: { type: 'string' },
    outDir: { type: 'string' },
  },
});

await buildRelease({ configFile: values.config, build: { outDir: values.outDir } });
