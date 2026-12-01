import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { newId } from '../ids.js';
import { MIGRATIONS_FOLDER } from '../migrate.js';

/** The last migration that `ca6df7f` shipped. Everything after it is an upgrade. */
export const CA6DF7F_LAST_TAG = '20261130203313_triggers_and_rules';

/** A name no other test run uses, with the prefix reserved for this suite. */
export function scratchName(what: string): string {
  return `t2fix_${what}_${newId().replaceAll('-', '')}`;
}

/** Run one statement on the server's maintenance database. */
export async function runOnServer(serverUrl: string, statement: string): Promise<void> {
  const url = new URL(serverUrl);
  url.pathname = '/postgres';
  const admin = postgres(url.toString(), { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(statement);
  } finally {
    await admin.end();
  }
}

export interface ScratchDatabase {
  name: string;
  /** URL with the same login as `serverUrl`. */
  url: string;
  drop(): Promise<void>;
}

/** Create an empty database: no migrations and no extensions. */
export async function createScratchDatabase(
  serverUrl: string,
  options: { owner?: string } = {},
): Promise<ScratchDatabase> {
  const name = scratchName('db');
  const owner = options.owner ? ` OWNER "${options.owner}"` : '';
  // template0: never inherits extensions somebody added to template1.
  await runOnServer(serverUrl, `CREATE DATABASE "${name}"${owner} TEMPLATE template0`);
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  return {
    name,
    url: url.toString(),
    drop: () => runOnServer(serverUrl, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`),
  };
}

export interface FakeMigration {
  when: number;
  tag: string;
  sql: string;
}

/** A migrations folder in the layout drizzle-kit writes. */
export function writeMigrationsFolder(migrations: FakeMigration[]): string {
  const folder = mkdtempSync(join(tmpdir(), 'aptura-migrations-'));
  mkdirSync(join(folder, 'meta'));
  for (const migration of migrations) {
    writeFileSync(join(folder, `${migration.tag}.sql`), migration.sql);
  }
  writeFileSync(
    join(folder, 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'postgresql',
      entries: migrations.map((migration, idx) => ({
        idx,
        version: '7',
        when: migration.when,
        tag: migration.tag,
        breakpoints: true,
      })),
    }),
  );
  return folder;
}

interface Journal {
  entries: { tag: string }[];
}

/** Copy the real migrations through `lastTag`, or stop just before it. */
export function migrationsUpTo(lastTag: string, { inclusive = true } = {}): string {
  const journal = JSON.parse(
    readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
  ) as Journal;
  const end = journal.entries.findIndex((entry) => entry.tag === lastTag);
  if (end === -1) throw new Error(`no migration called ${lastTag}`);
  const entries = journal.entries.slice(0, inclusive ? end + 1 : end);

  const folder = mkdtempSync(join(tmpdir(), 'aptura-migrations-'));
  mkdirSync(join(folder, 'meta'));
  for (const { tag } of entries) {
    copyFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), join(folder, `${tag}.sql`));
  }
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
  return folder;
}
