import { z } from 'zod';
import { readPayload, splitList, type IntakeAdapter } from '../adapter.js';

/*
 * One CSV row, as `{column: cell}`. The ops transport splits the file and
 * refuses an unknown column for the whole file before any row is read. Lists
 * (emails, phones, specialties) use semicolons.
 */

export const CSV_INTAKE_COLUMNS = [
  'id',
  'full_name',
  'first_name',
  'last_name',
  'emails',
  'phones',
  'linkedin',
  'npi',
  'orcid',
  'employer',
  'title',
  'start_date',
  'specialties',
  'city',
  'region',
  'country',
  'lawful_basis',
] as const;

const cell = z.string().max(500).optional();
const schema = z.object(Object.fromEntries(CSV_INTAKE_COLUMNS.map((column) => [column, cell])));

export const csvAdapter: IntakeAdapter = {
  source: 'csv',
  version: 'csv@1',
  label: 'CSV upload',
  description: `Columns: ${CSV_INTAKE_COLUMNS.join(', ')}. Lists use semicolons. A row's id column, when present, is its source record ID.`,
  prospectSourceKind: 'csv_upload',
  unknownFields: 'refuse',
  defaultLawfulBasis: 'legitimate_interest',
  rateLimit: { limit: 20, windowSeconds: 60 },
  signedHttp: false,
  format: 'csv',
  map(payload) {
    const read = readPayload(schema, payload, 'refuse');
    if (!read.ok) return read;
    const row = read.value as Partial<Record<(typeof CSV_INTAKE_COLUMNS)[number], string>>;
    const v = (column: (typeof CSV_INTAKE_COLUMNS)[number]) => {
      const value = row[column]?.trim();
      return value ? value : null;
    };
    const employer = v('employer');
    return {
      ok: true,
      stripped: [],
      refused: read.refused,
      draft: {
        name:
          v('first_name') || v('last_name')
            ? { given: v('first_name'), family: v('last_name') }
            : { full: v('full_name') },
        emails: splitList(v('emails')),
        phones: splitList(v('phones')),
        linkedin: v('linkedin'),
        npi: v('npi'),
        orcid: v('orcid'),
        jobs: employer
          ? [{ organization: employer, title: v('title'), start: v('start_date'), current: true }]
          : [],
        specialties: splitList(v('specialties')),
        location: { city: v('city'), region: v('region'), country: v('country') },
        consent: { lawfulBasis: v('lawful_basis') },
      },
      origins: {
        name:
          v('first_name') || v('last_name') ? 'column:first_name+last_name' : 'column:full_name',
        emails: 'column:emails',
        phones: 'column:phones',
        linkedinSlug: 'column:linkedin',
        npi: 'column:npi',
        orcid: 'column:orcid',
        jobs: 'column:employer+title+start_date',
        specialties: 'column:specialties',
        location: 'column:city+region+country',
        consent: v('lawful_basis') ? 'column:lawful_basis' : 'adapter-default',
      },
    };
  },
  samples: {
    valid: [
      'id,full_name,emails,phones,npi,employer,title,start_date,specialties,country',
      'csv-001,"Okafor, Adaeze, MD",adaeze.okafor@example.com,020 7946 0018,1555000003,Harborview Clinical Research,Cardiologist,2021-06,cardiology;heart failure,GB',
    ].join('\n'),
    invalid: [
      'id,full_name,emails,phones,npi,employer,title,start_date,specialties,country',
      'csv-002,Bram Example,bram.example@example,555-0199,1555000004,Harborview Clinical Research,Cardiologist,2031-01,cardiology,US',
    ].join('\n'),
  },
};
