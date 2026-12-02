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
  const emitted = Object.values(result.metafile.outputs).flatMap(({ inputs }) =>
    Object.entries(inputs)
      .filter(([, input]) => input.bytesInOutput > 0)
      .map(([path]) => path),
  );
  expect(emitted.filter((path) => path.includes('/core/http/'))).toEqual([]);
});

it('restricts direct core erasure calls to the application erasure transaction', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const { createSourceFile, forEachChild, isIdentifier, isStringLiteral, ScriptTarget } =
    await import('typescript');
  // `eraseExpert` refuses for now, so nothing else may build its own erasure.
  const forbidden = new Set([
    'eraseExpertPersonalData',
    'eraseCoreExpertPersonalData',
    'createErasure',
  ]);
  const directCalls: string[] = [];
  for (const app of ['api', 'worker'] as const) {
    const root = new URL(`../../${app}/src/`, import.meta.url);
    for (const file of await readdir(root, { recursive: true })) {
      if (
        !file.endsWith('.ts') ||
        file.endsWith('.test.ts') ||
        file.startsWith('testing/') ||
        (app === 'api' && file === 'core/erasure-hooks.ts') ||
        // The demo-only purge of made-up swarm experts; it runs the same hooks as erasure.
        (app === 'api' && file === 'demo-purge.ts')
      )
        continue;
      const path = new URL(file, root);
      const source = createSourceFile(file, await readFile(path, 'utf8'), ScriptTarget.Latest);
      forEachChild(source, function visit(node): void {
        if ((isIdentifier(node) || isStringLiteral(node)) && forbidden.has(node.text)) {
          directCalls.push(`${app}/${file}`);
        }
        forEachChild(node, visit);
      });
    }
  }
  expect(directCalls).toEqual([]);
});

it('fails startup for duplicate module hook names in a bundled worker', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const folder = await mkdtemp(join(tmpdir(), 'aptura-worker-bundle-'));
  try {
    const result = await build({
      entryPoints: [fileURLToPath(new URL('./main.ts', import.meta.url))],
      write: false,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      banner: {
        js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
      },
      plugins: [
        {
          name: 'duplicate-demo-hooks',
          setup(builder) {
            builder.onLoad({ filter: /\/modules\/applications\/hooks\.ts$/ }, () => ({
              loader: 'ts',
              contents:
                'export const hooks = { demo: [{ name: "experts.demo_cv", bind: () => ({}) }] };',
            }));
          },
        },
      ],
    });
    const bundle = result.outputFiles[0];
    if (bundle === undefined) throw new Error('Missing worker bundle');
    const entry = join(folder, 'worker.mjs');
    await writeFile(entry, bundle.contents);
    const child = spawnSync(process.execPath, [entry], {
      encoding: 'utf8',
      env: { NODE_ENV: 'production' },
      // Starting the bundle can take over 5 seconds on a busy machine.
      timeout: 20_000,
    });
    expect(child.status).toBe(1);
    expect(child.stderr).toBe('worker startup failed: invalid module hook configuration\n');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
