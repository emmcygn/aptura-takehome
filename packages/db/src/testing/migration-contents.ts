import { sql } from 'drizzle-orm';
import type { Db } from '../client.js';

type Row = Record<string, string | null>;
export type TableContents = Map<string, { columns: string[]; rows: Map<string, Row> }>;

/** Capture all application tables, excluding the runner's bookkeeping in the drizzle schema. */
export async function readTableContents(db: Db): Promise<TableContents> {
  const tables = await db.execute<{ name: string; columns: string[]; primary_key: string[] }>(sql`
    SELECT c.relname::text AS name,
           ARRAY(
             SELECT a.attname::text FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY a.attnum
           ) AS columns,
           ARRAY(
             SELECT a.attname::text FROM pg_constraint p
             JOIN pg_attribute a ON a.attrelid = p.conrelid AND a.attnum = ANY(p.conkey)
             WHERE p.conrelid = c.oid AND p.contype = 'p'
             ORDER BY a.attnum
           ) AS primary_key
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    ORDER BY c.relname
  `);
  const contents: TableContents = new Map();
  for (const { name, columns, primary_key: primaryKey } of tables) {
    // Text keeps Postgres timestamp and numeric precision and distinguishes SQL NULL from JSON null.
    const fields = columns.map((column) => {
      const identifier = sql.identifier(column);
      return sql`t.${identifier}::text AS ${identifier}`;
    });
    const rows = await db.execute<Row>(sql`
      SELECT ${sql.join(fields, sql`, `)} FROM ONLY public.${sql.identifier(name)} AS t
    `);
    if (primaryKey.length === 0) {
      // Use sorted row positions for keyless tables so duplicates are retained.
      rows.sort((left, right) => {
        const a = JSON.stringify(columns.map((column) => left[column]));
        const b = JSON.stringify(columns.map((column) => right[column]));
        return a < b ? -1 : Number(a > b);
      });
    }
    contents.set(name, {
      columns,
      rows: new Map(
        rows.map((row, index) => [
          primaryKey.length === 0
            ? `#${index + 1}`
            : JSON.stringify(primaryKey.map((column) => row[column])),
          row,
        ]),
      ),
    });
  }
  return contents;
}

export function tableRowCounts(contents: TableContents): Record<string, number> {
  return Object.fromEntries([...contents].map(([name, { rows }]) => [name, rows.size]));
}

export function assertContentsPreserved(expected: TableContents, actual: TableContents): void {
  const differences: string[] = [];
  for (const [name, before] of expected) {
    const after = actual.get(name);
    if (!after) {
      differences.push(`table ${name} is missing`);
      continue;
    }
    const columns = before.columns.filter((column) => {
      if (after.columns.includes(column)) return true;
      differences.push(`${name} field ${column} is missing`);
      return false;
    });
    for (const column of after.columns) {
      if (!before.columns.includes(column)) differences.push(`${name} field ${column} is extra`);
    }
    for (const [key, row] of before.rows) {
      const next = after.rows.get(key);
      if (!next) {
        differences.push(`${name} row ${key} is missing`);
        continue;
      }
      for (const column of columns) {
        if (row[column] !== next[column]) {
          differences.push(`${name} row ${key} field ${column} changed`);
        }
      }
    }
    for (const key of after.rows.keys()) {
      if (!before.rows.has(key)) differences.push(`${name} row ${key} is extra`);
    }
  }
  for (const name of actual.keys()) {
    if (!expected.has(name)) differences.push(`table ${name} is extra`);
  }
  if (differences.length > 0) throw new Error(differences.join('\n'));
}
