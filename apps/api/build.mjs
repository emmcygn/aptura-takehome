import { cp, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Bundles each process into one file with its dependencies, so the image needs
// no node_modules. Native modules (argon2) are copied next to it, for the
// platform this runs on: build inside the image, not on your own machine.
export function buildApi({ write = true, includeLocalChecker = false } = {}) {
  return build({
    entryPoints: {
      main: 'src/main.ts',
      migrate: 'src/migrate.ts',
      // Refuses to run anywhere except the approved AWS demo.
      'demo-seed': 'src/demo-seed.ts',
      'final-demo-seed': 'src/final-demo-seed.ts',
      // Made-up volume (`--count 500`). Local databases and the approved AWS demo only.
      'scale-seed': 'src/scale-seed.ts',
      // M3 one-off: missing seed agreements. Local and the approved AWS demo only.
      'backfill-agreements': 'src/backfill-agreements.ts',
      // C69: erase swarm test experts, close jobs, archive projects. Dry run without --yes.
      'demo-purge': 'src/demo-purge.ts',
      // Local databases and the approved AWS demo only (`live.sh reset`).
      'demo-reset': 'src/demo-reset.ts',
      ...(includeLocalChecker ? { 'check-local-cvs': 'src/core/files/check-local-cvs.ts' } : {}),
      'verify-upload-worker': 'src/core/files/verify-upload-worker.ts',
    },
    outdir: 'dist',
    bundle: true,
    write,
    metafile: true,
    define: { DOCUMENT_CHECK_BUILT: 'true' },
    platform: 'node',
    target: 'node22',
    format: 'esm',
    sourcemap: true,
    sourcesContent: false,
    loader: { '.node': 'copy' },
    // Bundled CommonJS packages still call `require` for Node's own modules.
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    // argon2 tries one package per platform; only this platform's is installed.
    logOverride: { 'require-resolve-not-external': 'silent' },
    logLevel: 'warning',
  });
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')) {
  await rm('dist', { recursive: true, force: true });
  await buildApi({ includeLocalChecker: !process.argv.includes('--production') });
  await cp('../../packages/db/migrations', 'dist/migrations', { recursive: true });

  // Resolve using the ports package, which owns the font dependency.
  const ports = createRequire(new URL('../../packages/ports/package.json', import.meta.url));
  const fontDir = 'dist/signed-pdf-font';
  await mkdir(fontDir, { recursive: true });
  await Promise.all([
    cp(ports.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'), `${fontDir}/DejaVuSans.ttf`),
    cp(ports.resolve('dejavu-fonts-ttf/LICENSE'), `${fontDir}/LICENSE`),
  ]);
}
