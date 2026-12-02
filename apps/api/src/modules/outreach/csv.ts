import type { ImportRow } from './identity.js';

export const CSV_COLUMNS = [
  'name',
  'email',
  'linkedin',
  'npi',
  'orcid',
  'phone',
  'employer',
  'title',
  'domains',
] as const;
export const MAX_CSV_ROWS = 200;

export type CsvResult =
  { ok: true; rows: ImportRow[] } | { ok: false; errors: { line: number; message: string }[] };

/** RFC 4180-ish: commas, double-quoted fields, doubled quotes inside quotes. */
export function parseCsvLines(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field.length === 0) quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += char;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim().length > 0));
}

/**
 * Checks the header and every row before anything is saved. `name` is
 * required; `domains` is a semicolon list. The row's key is its line number
 * plus a fingerprint, so pasting the same file into the same source is a no-op.
 */
export function parseProspectCsv(text: string): CsvResult {
  const lines = parseCsvLines(text);
  const [header, ...body] = lines;
  if (header === undefined)
    return { ok: false, errors: [{ line: 1, message: 'The CSV is empty.' }] };
  const columns = header.map((cell) => cell.trim().toLowerCase());
  const errors: { line: number; message: string }[] = [];
  const unknown = columns.filter((column) => !(CSV_COLUMNS as readonly string[]).includes(column));
  if (unknown.length > 0) {
    errors.push({ line: 1, message: `Unknown columns: ${unknown.join(', ')}.` });
  }
  if (!columns.includes('name')) errors.push({ line: 1, message: 'A name column is required.' });
  if (new Set(columns).size !== columns.length) {
    errors.push({ line: 1, message: 'A column appears twice.' });
  }
  if (body.length === 0) errors.push({ line: 2, message: 'There are no rows.' });
  if (body.length > MAX_CSV_ROWS) {
    errors.push({
      line: MAX_CSV_ROWS + 2,
      message: `Import at most ${MAX_CSV_ROWS} rows at once.`,
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  const rows: ImportRow[] = [];
  body.forEach((cells, index) => {
    const line = index + 2;
    if (cells.length !== columns.length) {
      errors.push({ line, message: `Expected ${columns.length} fields, found ${cells.length}.` });
      return;
    }
    const value = (name: (typeof CSV_COLUMNS)[number]) => {
      const at = columns.indexOf(name);
      const cell = at < 0 ? '' : (cells[at] ?? '').trim();
      return cell.length === 0 ? null : cell;
    };
    const fullName = value('name');
    if (fullName === null || fullName.length > 200) {
      errors.push({ line, message: 'Each row needs a name of up to 200 characters.' });
      return;
    }
    if (cells.some((cell) => cell.length > 500)) {
      errors.push({ line, message: 'A field is longer than 500 characters.' });
      return;
    }
    rows.push({
      sourceKey: `line-${line}:${cells.join('|').slice(0, 150)}`,
      fullName,
      email: value('email'),
      linkedin: value('linkedin'),
      npi: value('npi'),
      orcid: value('orcid'),
      phone: value('phone'),
      employer: value('employer'),
      title: value('title'),
      domains: (value('domains') ?? '')
        .split(';')
        .map((domain) => domain.trim())
        .filter(Boolean),
    });
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, rows };
}
