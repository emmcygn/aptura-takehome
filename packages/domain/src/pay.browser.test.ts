import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('bundles the domain entry point for browsers with only domain runtime code', async () => {
  // Use the esbuild already installed for the workspace's tsx tool.
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('tsx/package.json'))('esbuild');
  const {
    metafile,
  }: {
    metafile: {
      inputs: Record<string, unknown>;
      outputs: Record<string, { imports: unknown[] }>;
    };
  } = await build({
    absWorkingDir: fileURLToPath(new URL('../', import.meta.url)),
    entryPoints: ['src/index.ts'],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    treeShaking: false,
    write: false,
    metafile: true,
    logLevel: 'silent',
  });

  expect(Object.keys(metafile.inputs).sort(), 'Domain browser build inputs').toEqual([
    'src/application-status.ts',
    'src/contact.ts',
    'src/identity-match.ts',
    'src/index.ts',
    'src/legal.ts',
    'src/pay.ts',
    'src/payouts.ts',
    'src/quality.ts',
    'src/rubric.ts',
    'src/steps.ts',
    'src/stuck.ts',
  ]);
  expect(Object.values(metafile.outputs).flatMap((output) => output.imports)).toEqual([]);
});
