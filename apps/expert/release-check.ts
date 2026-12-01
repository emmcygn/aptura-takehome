import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runnerImport, type Plugin } from 'vite';
import type { pageRegistry } from './src/pages';

const serverModule =
  /(?:apps\/api|packages\/(?:db|config|ports)|node:|fastify|drizzle-orm|@trpc\/(?:tanstack-react-query|server\/(?:adapters|dist\/(?:node|adapters)))|@aws-sdk|@node-rs|browser-external)/;
const serverCode =
  /(?:No procedure found on path|This is a server-only package|node:crypto|pragma: server-only)/;
const secret =
  /(?:DATABASE_URL|AWS_SECRET_ACCESS_KEY|-----BEGIN [A-Z ]*PRIVATE KEY-----|aptura_session_|AKIA[A-Z0-9]{16}|(?:postgres(?:ql)?|mysql):\/\/[^\s/]+:[^\s/]+@)/;

export function releaseCheck(): Plugin {
  let root: string;
  return {
    name: 'aptura-release-check',
    apply: 'build',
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
    async writeBundle(options, bundle) {
      if (!options.dir) this.error('Expected a release directory');
      const dir = resolve(root, options.dir);
      const expected = new Set(Object.keys(bundle));

      const checkDirectory = async (directory: string, prefix = '') => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const name = prefix + entry.name;
          const file = resolve(directory, entry.name);
          if (entry.isDirectory()) {
            await checkDirectory(file, name + '/');
            continue;
          }
          if (!entry.isFile() || /\.map$/i.test(name)) {
            this.error(`Unexpected release file: ${name}`);
          }
          const contents = await readFile(file, 'latin1');
          if (secret.test(contents)) this.error(`Possible secret in release file: ${name}`);
          if (serverCode.test(contents)) this.error(`Server code in release file: ${name}`);
          if (/sourceMappingURL/i.test(contents)) this.error(`Public source map in: ${name}`);
          if (!expected.delete(name)) this.error(`Unexpected release file: ${name}`);
        }
      };
      await checkDirectory(dir);
      if (expected.size) this.error(`Missing release files: ${[...expected].join(', ')}`);
    },
  };
}
