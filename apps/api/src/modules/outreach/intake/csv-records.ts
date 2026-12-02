import type { IntakeSource } from '@aptura/db';
import { CSV_INTAKE_COLUMNS } from './adapters/csv.js';
import { csvToRecords, MAX_BATCH_RECORDS } from './envelope.js';
import { normalizeLinkedinStrict } from './normalize.js';

/**
 * CSV text for the CSV and LinkedIn export sources, split into records. Ops
 * sends one request's worth; the CLI reads a whole file and chunks it.
 */
export function csvRecords(source: IntakeSource, text: string, options: { maxRows?: number } = {}) {
  const maxRows = options.maxRows ?? MAX_BATCH_RECORDS;
  if (source === 'linkedin_export') {
    return csvToRecords(text, {
      columns: null,
      maxRows,
      idColumn: (row) => {
        const slug = row.URL ? normalizeLinkedinStrict(row.URL) : null;
        return slug?.ok ? `linkedin:${slug.value}` : null;
      },
    });
  }
  return csvToRecords(text, { columns: CSV_INTAKE_COLUMNS, idColumn: 'id', maxRows });
}
