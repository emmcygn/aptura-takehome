import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

it('the worker contains no HTTP server, tRPC, router or password hashing code', async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./main.ts', import.meta.url))],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
  });
  const inputs = Object.keys(result.metafile.inputs);

  // Proves the list is the real thing before checking what is missing from it.
  expect(inputs.some((path) => path.endsWith('modules/profiles/handlers.ts'))).toBe(true);
  const forbidden =
    /node_modules\/(@?fastify|@fastify\/|@trpc\/|@node-rs\/)|api\/src\/(main|server|trpc|router|context)\.ts|\/router\.ts$/;
  expect(inputs.filter((path) => forbidden.test(path))).toEqual([]);
});
