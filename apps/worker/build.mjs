import { cp, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Bundles the worker into one file with its dependencies, so the image needs
// no node_modules.
await rm('dist', { recursive: true, force: true });
await build({
  entryPoints: {
    main: 'src/main.ts',
    // A separate thread. `extract.ts` loads it from the same folder as `main.js`.
    // Resolved from this file, so the build works from any folder.
    'extract-worker': fileURLToPath(
      new URL('../api/src/modules/profiles/cv/extract-worker.ts', import.meta.url),
    ),
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  sourcesContent: false,
  // Bundled CommonJS packages still call `require` for Node's own modules.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'warning',
});

// Resolve using the ports package, which owns the font dependency.
const { resolve } = createRequire(new URL('../../packages/ports/package.json', import.meta.url));
const fontDir = 'dist/signed-pdf-font';
await mkdir(fontDir, { recursive: true });
await Promise.all([
  cp(resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'), `${fontDir}/DejaVuSans.ttf`),
  cp(resolve('dejavu-fonts-ttf/LICENSE'), `${fontDir}/LICENSE`),
]);
