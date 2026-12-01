import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { appRouter } from './router.js';
import { eventRegistry, jobRegistry } from './registry.js';
import { buildJobHandlers } from './job-handlers.js';
import type { AppDeps } from './deps.js';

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

  it('composes live routes, handlers and checked event definitions', () => {
    for (const name of names) expect(appRouter._def.record).toHaveProperty(name);
    expect(Object.keys(buildJobHandlers({} as AppDeps)).sort()).toEqual(
      [...jobRegistry.keys()].sort(),
    );
    for (const definition of eventRegistry.values())
      expect(definition.check).toBeTypeOf('function');
  });

  it('does not import another module through static or dynamic imports', () => {
    const offenders: string[] = [];
    for (const name of names) {
      const folder = resolve(src, 'modules', name);
      for (const file of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
        if (!file.endsWith('.ts')) continue;
        const filename = resolve(folder, file);
        const code = readFileSync(filename, 'utf8');
        for (const imported of ts.preProcessFile(code, true, true).importedFiles) {
          const path = imported.fileName;
          const target =
            ts.resolveModuleName(
              path,
              filename,
              {
                moduleResolution: ts.ModuleResolutionKind.Bundler,
              },
              ts.sys,
            ).resolvedModule?.resolvedFileName ?? resolve(folder, path);
          const other = /\/modules\/([^/]+)\//.exec(target)?.[1];
          if (other !== undefined && other !== name) offenders.push(`${name}/${file}: ${path}`);
          if (path.endsWith('/core-events.js') || path.endsWith('/registry.js')) {
            if (!file.endsWith('.test.ts')) offenders.push(`${name}/${file}: ${path}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

const tableWrites =
  /\b(?:insert\s+into|update|delete\s+from|truncate(?:\s+table)?|copy|merge\s+into)\s+(?:(?:"?public"?|\w+)\s*\.\s*)?"?(?:events|outbox_messages)"?(?![\w])/i;
const protectedTables = new Set(['events', 'outboxMessages']);
const writerCalls = new Set(['appendEventRow', 'recordEvent']);
const ormWrites = new Set(['insert', 'update', 'delete']);

function forbiddenWrites(
  source: ts.SourceFile,
  checker?: ts.TypeChecker,
  module = false,
): string[] {
  const offenders: string[] = [];
  function originalName(expression: ts.Expression): string {
    const target = ts.isPropertyAccessExpression(expression) ? expression.name : expression;
    const symbol = checker?.getSymbolAtLocation(target);
    if (symbol !== undefined && checker !== undefined) {
      return (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).name;
    }
    return ts.isIdentifier(target) ? target.text : '';
  }
  function visit(node: ts.Node): void {
    if (
      (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) &&
      tableWrites.test(node.text)
    ) {
      offenders.push('raw protected-table write');
    }
    if (ts.isCallExpression(node)) {
      const fn = originalName(node.expression);
      const table = node.arguments[0];
      if (ormWrites.has(fn) && table !== undefined && protectedTables.has(originalName(table))) {
        offenders.push('ORM protected-table write');
      }
      if (module && (writerCalls.has(fn) || fn === 'sendEnvelope' || fn === 'enqueue')) {
        offenders.push('unscoped event or queue write');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return offenders;
}

it('detects forbidden ORM writes and quoted, schema-qualified raw SQL writes', () => {
  const source = ts.createSourceFile(
    'fixture.ts',
    [
      'tx.insert(events).values(row);',
      'tx.execute(sql`INSERT INTO "public"."events" VALUES (1)`);',
      "ctx.ports.queue.enqueue('profile.parse', payload);",
    ].join('\n'),
    ts.ScriptTarget.Latest,
    true,
  );
  expect(forbiddenWrites(source, undefined, true)).toEqual([
    'ORM protected-table write',
    'raw protected-table write',
    'unscoped event or queue write',
  ]);
});

it('restricts event and outbox writes to their approved entry points', () => {
  const roots = [src, resolve(src, '../../../packages/db/src'), resolve(src, '../../worker/src')];
  const filenames = roots.flatMap((root) =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
      .map((file) => resolve(root, file)),
  );
  const program = ts.createProgram(filenames, {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const approved = [
    '/core/jobs/outbox.ts',
    '/core/jobs/relay.ts',
    '/core/jobs/recovery.ts',
    '/core/jobs/delivery.ts',
    '/core/cleanup.ts',
    '/packages/db/src/append-event.ts',
    '/packages/db/src/seed.ts',
  ];
  const offenders = filenames.flatMap((filename) => {
    if (approved.some((suffix) => filename.endsWith(suffix))) return [];
    const source = program.getSourceFile(filename);
    if (source === undefined) throw new Error('source file missing');
    return forbiddenWrites(source, checker, filename.startsWith(resolve(src, 'modules') + '/')).map(
      (violation) => `${filename}: ${violation}`,
    );
  });
  expect(offenders).toEqual([]);
});
