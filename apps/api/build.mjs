import { cp, rm } from 'node:fs/promises';
import { build } from 'esbuild';

// Bundles each process into one file with its dependencies, so the image needs
// no node_modules. Native modules (argon2) are copied next to it, for the
// platform this runs on: build inside the image, not on your own machine.
await rm('dist', { recursive: true, force: true });
await build({
  entryPoints: {
    main: 'src/main.ts',
    migrate: 'src/migrate.ts',
    'check-local-cvs': 'src/core/files/check-local-cvs.ts',
    'verify-upload-worker': 'src/core/files/verify-upload-worker.ts',
  },
  outdir: 'dist',
  bundle: true,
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
await cp('../../packages/db/migrations', 'dist/migrations', { recursive: true });
