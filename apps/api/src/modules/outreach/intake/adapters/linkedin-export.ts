import { z } from 'zod';
import { readPayload, type IntakeAdapter } from '../adapter.js';

/*
 * An example adapter for a LinkedIn "Connections" export row
 * (First Name, Last Name, URL, Email Address, Company, Position, Connected On).
 * The export gains columns over time, so this one strips unknown columns and
 * notes their names instead of quarantining the row. The profile URL's slug is
 * the source record ID.
 */

const cell = z.string().max(500).optional();
const COLUMNS = [
  'First Name',
  'Last Name',
  'URL',
  'Email Address',
  'Company',
  'Position',
  'Connected On',
] as const;
const schema = z.object(Object.fromEntries(COLUMNS.map((column) => [column, cell])));

export const linkedinExportAdapter: IntakeAdapter = {
  source: 'linkedin_export',
  version: 'linkedin_export@1',
  label: 'LinkedIn export (example)',
  description: `A LinkedIn Connections.csv. Columns: ${COLUMNS.join(', ')}. Extra columns are dropped and noted.`,
  prospectSourceKind: 'csv_upload',
  unknownFields: 'strip',
  defaultLawfulBasis: 'legitimate_interest',
  rateLimit: { limit: 10, windowSeconds: 60 },
  signedHttp: false,
  format: 'csv',
  map(payload) {
    const read = readPayload(schema, payload, 'strip', {}, COLUMNS);
    if (!read.ok) return read;
    const row = read.value as Partial<Record<(typeof COLUMNS)[number], string>>;
    const v = (column: (typeof COLUMNS)[number]) => row[column]?.trim() || null;
    const company = v('Company');
    return {
      ok: true,
      stripped: read.stripped,
      refused: read.refused,
      draft: {
        name: { given: v('First Name'), family: v('Last Name') },
        emails: [v('Email Address')],
        linkedin: v('URL'),
        jobs: company ? [{ organization: company, title: v('Position'), current: true }] : [],
      },
      origins: {
        name: 'column:First Name+Last Name',
        emails: 'column:Email Address',
        linkedinSlug: 'column:URL',
        jobs: 'column:Company+Position',
        consent: 'adapter-default',
      },
    };
  },
  samples: {
    valid: [
      'First Name,Last Name,URL,Email Address,Company,Position,Connected On,Tags',
      'Thaddeus,Example,https://www.linkedin.com/in/thaddeus-example-01,,Granite Peak Capital,Partner,02 Dec 2026,vip',
    ].join('\n'),
    invalid: [
      'First Name,Last Name,URL,Email Address,Company,Position,Connected On',
      'Juniper,,https://www.linkedin.com/company/example-co,,Example Co,CEO,02 Dec 2026',
    ].join('\n'),
  },
};
