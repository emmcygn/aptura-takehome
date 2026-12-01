import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('.', import.meta.url));

describe('what front-ends get from @aptura/api', () => {
  it('is types only: no server code can reach a browser bundle', async () => {
    const result = await build({
      stdin: {
        // The second import is the mistake this guards against: even using the
        // package as a value must not pull anything in.
        contents: `
          import type { AppRouter } from '@aptura/api';
          import * as api from '@aptura/api';
          export const keys: string[] = Object.keys(api);
          export type Router = AppRouter;
        `,
        loader: 'ts',
        resolveDir: fileURLToPath(new URL('../../worker', import.meta.url)),
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: 'browser',
      format: 'esm',
      absWorkingDir: src,
    });

    expect(Object.keys(result.metafile.inputs).sort()).toEqual(['<stdin>', 'index.ts']);
  });
});

describe('modules', () => {
  const names = readdirSync(new URL('./modules', import.meta.url), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  it('are the ones in the strand table', () => {
    expect(names.sort()).toEqual([
      'applications',
      'assessments',
      'experts',
      'integrity',
      'jobs',
      'matching',
      'notifications',
      'onboarding',
      'profiles',
      'projects',
      'search',
      'staffing',
    ]);
  });

  it.each(names)('%s is wired in everywhere, so its team edits no shared file', (name) => {
    const shared = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

    expect(shared('./router.ts')).toContain(`./modules/${name}/index.js`);
    expect(shared('./registry.ts')).toContain(`./modules/${name}/events.js`);
    expect(shared('./registry.ts')).toContain(`./modules/${name}/jobs.js`);
    expect(shared('./job-handlers.ts')).toContain(`./modules/${name}/handlers.js`);
    expect(shared('./errors.ts')).toContain(`./modules/${name}/errors.js`);
  });

  it('never import from another module', () => {
    const offenders: string[] = [];
    for (const name of names) {
      const folder = new URL(`./modules/${name}/`, import.meta.url);
      for (const file of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
        if (!file.endsWith('.ts')) continue;
        const text = readFileSync(new URL(file, folder), 'utf8');
        for (const [, path = ''] of text.matchAll(/from '((?:\.\.\/)+[^']+)'/g)) {
          const target = new URL(path, new URL(file, folder)).pathname;
          const other = /\/modules\/([^/]+)\//.exec(target)?.[1];
          if (other !== undefined && other !== name) offenders.push(`${name}/${file}: ${path}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
