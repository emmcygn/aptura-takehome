// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build, type Rolldown } from 'vite';
import { beforeAll, describe, expect, it } from 'vitest';

const galleryConfig = fileURLToPath(new URL('../gallery/vite.config.ts', import.meta.url));
const domainRoot = fileURLToPath(new URL('../../domain/', import.meta.url)).replaceAll('\\', '/');

/**
 * Builds the gallery with Vite. The gallery folder is the Vite root, so Tailwind's automatic
 * scanning never reaches `src/`. Classes from `src/` can only get in through `@source` in
 * styles.css, which is how an app in `apps/` uses this package.
 */
describe('a real Vite build', () => {
  let css = '';
  let moduleIds: string[] = [];
  let fontFiles: string[] = [];

  beforeAll(async () => {
    const result = (await build({
      configFile: galleryConfig,
      logLevel: 'error',
      build: { write: false },
    })) as Rolldown.RolldownOutput;
    for (const file of result.output) {
      if (file.type === 'chunk') moduleIds.push(...file.moduleIds);
      else if (file.fileName.endsWith('.css')) css += String(file.source);
      else if (file.fileName.endsWith('.woff2')) fontFiles.push(file.fileName);
    }
    moduleIds = moduleIds.map((id) => id.replaceAll('\\', '/'));
    fontFiles = [...new Set(fontFiles)];
  }, 60_000);

  it('includes classes that are only used inside this package', () => {
    for (const selector of ['.h-control', '.bg-accent-tint', '.text-warning-ink', '.p-card']) {
      expect(css).toContain(selector);
    }
  });

  it('keeps both density settings', () => {
    expect(css).toMatch(/\[data-density=["']?compact["']?\]/);
    expect(css).toContain('var(--ui-control-height)');
  });

  it('includes the fonts as local files, with nothing loaded from the network', () => {
    expect(fontFiles.some((name) => name.includes('inter'))).toBe(true);
    expect(fontFiles.some((name) => name.includes('instrument-serif'))).toBe(true);
    expect(css).not.toMatch(/(?:url\(|@import)\s*["']?(?:https?:)?\/\//);
  });

  it('bundles UI and shared pay code without database or server modules', () => {
    expect(moduleIds.some((id) => id.includes('/packages/ui/src/status-badge.tsx'))).toBe(true);
    const domainModules = moduleIds
      .filter((id) => id.startsWith(domainRoot))
      .map((id) => id.slice(domainRoot.length))
      .sort();
    expect(domainModules, 'Gallery browser build domain modules').toEqual(['src/pay.ts']);
    expect(moduleIds.filter((id) => /\/packages\/(?!ui\/|domain\/)/.test(id))).toEqual([]);
    expect(
      moduleIds.filter((id) =>
        /\/apps\/(?:api|worker)\/|browser-external|\/node_modules\/(?:drizzle-orm|pg|@aws-sdk|fastify)\//.test(
          id,
        ),
      ),
    ).toEqual([]);
  });
});

describe('source rules', () => {
  const src = fileURLToPath(new URL('.', import.meta.url));
  const files = readdirSync(src).filter((n) => /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n));

  it.each(files)(
    '%s uses only domain workspace code at runtime and never reads process.env',
    (n) => {
      const code = readFileSync(`${src}/${n}`, 'utf8');
      for (const line of code.split('\n').filter((l) => /from '@aptura\/(?!domain')/.test(l))) {
        expect(line).toMatch(/^(?:import|export) type /);
      }
      expect(code).not.toContain('process.env');
    },
  );
});
