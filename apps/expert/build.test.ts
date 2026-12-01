import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { cp, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { build } from 'vite';
import { buildRelease } from './release-check';
import { expect, it } from 'vitest';
import { isAllowedOrigin, siteOf } from '../api/src/core/http/site';
import config, { appProxy, appPort } from './vite.config';

it('fixes the dev port and app identity while preserving Origin', () => {
  expect(appPort).toBe(5173);
  expect(appProxy).toMatchObject({
    target: 'http://localhost:4000',
    changeOrigin: false,
    headers: { 'x-aptura-app': 'expert' },
  });
  expect(Object.keys(appProxy.headers ?? {}).map((name) => name.toLowerCase())).not.toContain(
    'origin',
  );
  expect(appProxy.rewrite).toBeUndefined();
  expect(config.server).toMatchObject({
    port: 5173,
    strictPort: true,
    proxy: { '^/api(?:/|$)': appProxy },
  });
  const env = {
    NODE_ENV: 'development',
    EXPERT_APP_URL: 'http://localhost:5173',
    OPS_APP_URL: 'http://localhost:5174',
  } as const;
  const site = siteOf(appProxy.headers ?? {}, env);
  expect(site).toBe('expert');
  expect(isAllowedOrigin(env.EXPERT_APP_URL, site, env)).toBe(true);
  expect(isAllowedOrigin(env.OPS_APP_URL, site, env)).toBe(false);
  expect(isAllowedOrigin(undefined, site, env)).toBe(false);
});

function runBuild(...args: string[]) {
  const { scripts } = createRequire(import.meta.url)('./package.json') as {
    scripts: { build: string };
  };
  return promisify(execFile)('/bin/sh', ['-c', `exec ${scripts.build} "$@"`, 'build', ...args], {
    env: {
      PATH: dirname(process.execPath) + ':' + resolve('node_modules/.bin') + ':/usr/bin:/bin',
    },
  });
}

it('fails the package build when the last post hook writes a hidden file', async () => {
  await fixture(async (root) => {
    const outDir = resolve(root, 'dist');
    const configFile = resolve(root, 'vite.config.mts');
    await writeFile(
      configFile,
      `import { writeFile } from 'node:fs/promises';
import config from ${JSON.stringify(resolve('vite.config.ts'))};
export default {
  ...config,
  plugins: [...config.plugins, {
    name: 'last-release-writer',
    enforce: 'post',
    closeBundle: {
      order: 'post',
      sequential: true,
      handler: () => writeFile(${JSON.stringify(resolve(outDir, '.unexpected'))}, 'late fixture'),
    },
  }],
};`,
    );
    const command = runBuild('--config', configFile, '--outDir', outDir);
    await expect(command).rejects.toThrow('Unexpected release path: .unexpected');
    expect(await readFile(resolve(outDir, '.unexpected'), 'utf8')).toBe('late fixture');
  });
});

it('writes a release with a same-origin tRPC endpoint and zero source maps', async () => {
  await fixture(async (root) => {
    const outDir = resolve(root, 'dist');
    await runBuild('--outDir', outDir);
    const html = await readFile(resolve(outDir, 'index.html'), 'utf8');
    const entry = /<script[^>]+src="\/(assets\/[^"]+\.js)"/.exec(html)?.[1];
    if (!entry) throw new Error('Missing app entry');
    const js = await readFile(resolve(outDir, entry), 'utf8');
    expect(/["'\x60]\/api\/trpc["'\x60]/.test(js)).toBe(true);
    const assets = await readdir(resolve(outDir, 'assets'));
    // These APIs could let an auth write outlive its document and Web Lock.
    for (const asset of assets.filter((file) => file.endsWith('.js'))) {
      const source = await readFile(resolve(outDir, 'assets', asset), 'utf8');
      expect(source).not.toMatch(/\b(?:keepalive|sendBeacon|serviceWorker)\b/);
    }
    const css = await Promise.all(
      assets
        .filter((file) => file.endsWith('.css'))
        .map((file) => readFile(resolve(outDir, 'assets', file), 'utf8')),
    );
    expect(css.join('')).toMatch(/\[data-page-heading\]:focus-visible\{outline:none\}/);
    expect(css.join('')).toMatch(
      /(?:^|[{}]):focus-visible\{outline:2px solid var\(--color-focus\)/,
    );
    expect(assets.filter((file) => file.endsWith('.js')).length).toBeGreaterThan(1);
    expect(assets.some((file) => file.endsWith('.map'))).toBe(false);
  });
});

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(resolve(tmpdir(), 'aptura-build-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it('audits and ships the optional root files copied from public', async () => {
  await fixture(async (root) => {
    const outDir = resolve(root, 'dist');
    const publicDir = resolve(root, 'public');
    await mkdir(publicDir);
    const files = { 'favicon.ico': 'Synthetic icon', 'robots.txt': 'User-agent: *' };
    for (const [name, contents] of Object.entries(files)) {
      await writeFile(resolve(publicDir, name), contents);
    }
    await buildRelease({ publicDir, build: { outDir, emptyOutDir: true } });
    for (const [name, contents] of Object.entries(files)) {
      expect(await readFile(resolve(outDir, name), 'utf8')).toBe(contents);
    }
    await writeFile(resolve(publicDir, 'robots.txt'), '-----BEGIN PRIVATE KEY-----');
    await expect(buildRelease({ publicDir, build: { outDir, emptyOutDir: true } })).rejects.toThrow(
      'Possible secret in release file: robots.txt',
    );
  });
});

it.each([
  ['unexpected.map', '{}', /unexpected.*unexpected\.map/i],
  ['unexpected.txt', 'Synthetic release fixture', /unexpected.*unexpected\.txt/i],
  ['secret.txt', '-----BEGIN PRIVATE KEY-----', /secret.*secret\.txt/i],
])('rejects unsafe files in the release directory (%s)', async (name, contents, message) => {
  await fixture(async (root) => {
    const publicDir = resolve(root, 'public');
    await mkdir(publicDir);
    await writeFile(resolve(publicDir, name), contents);
    await expect(
      buildRelease({ publicDir, build: { outDir: resolve(root, 'dist'), emptyOutDir: true } }),
    ).rejects.toThrow(message);
  });
});

it.each(['extra.html', '.hidden', 'nested/index.html', 'assets-extra/file.js'])(
  'rejects a Vite-emitted release file outside the allowed paths (%s)',
  async (fileName) => {
    await fixture(async (root) => {
      await expect(
        buildRelease({
          plugins: [
            {
              name: 'test-emitted-file',
              generateBundle() {
                this.emitFile({ type: 'asset', fileName, source: 'Synthetic fixture' });
              },
            },
          ],
          build: { outDir: resolve(root, 'dist'), emptyOutDir: true },
        }),
      ).rejects.toThrow(`Unexpected release path: ${fileName}`);
    });
  },
);

it.each(['public', 'writeBundle', 'closeBundle'] as const)(
  'checks hidden disk output from %s',
  async (source) => {
    await fixture(async (root) => {
      const outDir = resolve(root, 'dist');
      const publicDir = resolve(root, 'public');
      await mkdir(publicDir);
      if (source === 'public') await writeFile(resolve(publicDir, '.hidden'), 'Synthetic fixture');
      await expect(
        buildRelease({
          publicDir,
          plugins: [
            {
              name: 'test-written-file',
              async writeBundle() {
                if (source === 'writeBundle')
                  await writeFile(resolve(outDir, '.hidden'), 'Synthetic fixture');
              },
              async closeBundle() {
                if (source === 'closeBundle')
                  await writeFile(resolve(outDir, '.hidden'), 'Synthetic fixture');
              },
            },
          ],
          build: { outDir, emptyOutDir: true },
        }),
      ).rejects.toThrow('Unexpected release path: .hidden');
    });
  },
);

it('rejects a reachable tRPC server dispatch buried in an options proxy', async () => {
  await expect(
    build({
      plugins: [
        {
          name: 'test-server-import',
          enforce: 'pre',
          transform(code, id) {
            if (!id.endsWith('/src/main.tsx')) return;
            return (
              code +
              "\nimport { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';\nObject.assign(window, { testServerImport: createTRPCOptionsProxy });"
            );
          },
        },
      ],
      build: { write: false },
    }),
  ).rejects.toThrow(/server module in browser bundle|server code in browser bundle/i);
});

it.each([
  ['duplicate', "export { default } from './first.route';", /duplicate page path/i],
  ['missing', "export default { path: '/missing', title: 'Missing' };", /missing page file/i],
])('fails production builds for a %s discovered page', async (_kind, source, message) => {
  await fixture(async (root) => {
    await cp('src/pages.ts', resolve(root, 'src/pages.ts'), { recursive: true });
    const directory = resolve(root, 'src/strands/fixture');
    await mkdir(directory, { recursive: true });
    await writeFile(
      resolve(directory, 'first.route.ts'),
      "export default { path: '/first', title: 'First' };",
    );
    await writeFile(
      resolve(directory, 'first.page.tsx'),
      'export default function Page() { return null; }',
    );
    await writeFile(resolve(directory, 'second.route.ts'), source);
    const configFile = resolve('vite.config.ts');
    await expect(build({ root, configFile, build: { write: false } })).rejects.toThrow(message);
  });
});
