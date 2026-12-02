import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build, runnerImport, type InlineConfig, type Plugin } from 'vite';
import type { pageRegistry } from './src/pages';

const serverModule =
  /(?:apps\/api|packages\/(?:db|config|ports)|node:|fastify|drizzle-orm|@trpc\/(?:tanstack-react-query|server\/(?:adapters|dist\/(?:node|adapters)))|@aws-sdk|@node-rs|browser-external)/;
const serverCode =
  /(?:No procedure found on path|This is a server-only package|node:crypto|pragma: server-only)/;
const secret =
  /(?:DATABASE_URL|AWS_SECRET_ACCESS_KEY|-----BEGIN [A-Z ]*PRIVATE KEY-----|aptura_session_|AKIA[A-Z0-9]{16}|(?:postgres(?:ql)?|mysql):\/\/[^\s/]+:[^\s/]+@)/;

const optionalRootFiles = new Set([
  'favicon.ico',
  'robots.txt',
  // The logo, copied from public/brand. Emails link to the expert site's copy.
  'brand/aptura-logo.svg',
  'brand/aptura-mark.svg',
  'brand/aptura-mark.png',
]);

export function releaseCheck(): Plugin {
  let root: string;
  return {
    name: 'aptura-release-check',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      root = config.root;
    },
    async buildStart() {
      const { module } = await runnerImport<{ pageRegistry: typeof pageRegistry }>(
        resolve(root, 'src/pages.ts'),
        { root, envDir: false },
      );
      if (module.pageRegistry.error) this.error(module.pageRegistry.error);
    },
    generateBundle(_options, bundle) {
      for (const asset of Object.values(bundle)) {
        if (asset.type !== 'chunk') continue;
        for (const id of Object.keys(asset.modules)) {
          const path = id.replaceAll('\\', '/').split('/node_modules/').at(-1) ?? id;
          if (serverModule.test(path)) this.error(`Server module in browser bundle: ${path}`);
        }
        if (serverCode.test(asset.code))
          this.error(`Server code in browser bundle: ${asset.fileName}`);
      }
    },
  };
}

export async function buildRelease(config: InlineConfig = {}) {
  const outputs = new Map<string, Set<string>>();
  let root: string;
  await build({
    ...config,
    build: { ...config.build, write: true },
    plugins: [
      ...(config.plugins ?? []),
      {
        name: 'aptura-release-outputs',
        configResolved(config) {
          root = config.root;
        },
        writeBundle(options, bundle) {
          if (!options.dir) this.error('Expected a release directory');
          const dir = resolve(root, options.dir);
          const expected = outputs.get(dir) ?? new Set<string>();
          for (const name of Object.keys(bundle)) expected.add(name);
          outputs.set(dir, expected);
        },
      },
    ],
  });
  if (!outputs.size) throw new Error('Expected a release directory');
  for (const [dir, expected] of outputs) {
    await checkDirectory(dir, expected);
    if (expected.size) throw new Error(`Missing release files: ${[...expected].join(', ')}`);
  }
}

async function checkDirectory(directory: string, expected: Set<string>, prefix = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = prefix + entry.name;
    const file = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      await checkDirectory(file, expected, name + '/');
      continue;
    }
    if (!entry.isFile() || /\.map$/i.test(name)) {
      throw new Error(`Unexpected release file: ${name}`);
    }
    const contents = await readFile(file, 'latin1');
    if (secret.test(contents)) throw new Error(`Possible secret in release file: ${name}`);
    if (serverCode.test(contents)) throw new Error(`Server code in release file: ${name}`);
    if (/sourceMappingURL/i.test(contents)) throw new Error(`Public source map in: ${name}`);
    if (!name.startsWith('assets/') && name !== 'index.html' && !optionalRootFiles.has(name)) {
      throw new Error(`Unexpected release path: ${name}`);
    }
    if (!expected.delete(name) && !optionalRootFiles.has(name)) {
      throw new Error(`Unexpected release file: ${name}`);
    }
  }
}
