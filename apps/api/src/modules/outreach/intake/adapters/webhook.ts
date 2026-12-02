import { z } from 'zod';
import { readPayload, type IntakeAdapter } from '../adapter.js';
import { CREDENTIAL_KINDS } from '../candidate.js';

/*
 * The generic webhook: any partner system posts records already close to the
 * canonical shape, signed with HMAC-SHA256 (see `signature.ts`). Strict: an
 * unknown field anywhere quarantines the record.
 */

const s = (max: number) => z.string().max(max);
const name = z.object({
  full: s(300).optional(),
  given: s(100).optional(),
  middle: s(100).optional(),
  family: s(100).optional(),
  prefix: s(100).optional(),
  suffix: s(100).optional(),
});
const job = z.object({
  organization: s(300),
  title: s(300).nullable().optional(),
  start: s(20).nullable().optional(),
  end: s(20).nullable().optional(),
  current: z.boolean().optional(),
});
const credential = z.object({
  kind: z.enum(CREDENTIAL_KINDS),
  name: s(300),
  issuer: s(200).nullable().optional(),
  region: s(100).nullable().optional(),
});
const location = z.object({
  city: s(100).nullable().optional(),
  region: s(100).nullable().optional(),
  country: s(60).nullable().optional(),
});
const consent = z.object({
  lawfulBasis: s(40),
  consentGiven: z.boolean().nullable().optional(),
  capturedAt: s(40).nullable().optional(),
  noticeVersion: s(40).nullable().optional(),
});
const schema = z.object({
  name,
  emails: z.array(s(320)).max(5).optional(),
  phones: z.array(s(40)).max(5).optional(),
  linkedin: s(300).nullable().optional(),
  npi: s(20).nullable().optional(),
  orcid: s(60).nullable().optional(),
  jobs: z.array(job).max(20).optional(),
  credentials: z.array(credential).max(20).optional(),
  location: location.nullable().optional(),
  specialties: z.array(s(60)).max(20).optional(),
  headline: s(1000).nullable().optional(),
  consent,
});

const keys = (shape: z.ZodObject) => Object.keys(shape.shape);

export const webhookAdapter: IntakeAdapter = {
  source: 'webhook',
  version: 'webhook@1',
  label: 'Webhook (signed JSON)',
  description:
    'Partner systems POST JSON to /api/intake/v1/webhook, signed with HMAC-SHA256 over "<timestamp>.<body>". Requests older than five minutes are refused.',
  prospectSourceKind: 'agent_run',
  unknownFields: 'refuse',
  defaultLawfulBasis: null,
  rateLimit: { limit: 120, windowSeconds: 60 },
  signedHttp: true,
  format: 'json',
  map(payload) {
    const read = readPayload(schema, payload, 'refuse', {
      name: keys(name),
      jobs: keys(job),
      credentials: keys(credential),
      location: keys(location),
      consent: keys(consent),
    });
    if (!read.ok) return read;
    const p = read.value;
    return {
      ok: true,
      stripped: [],
      refused: read.refused,
      draft: {
        name: p.name,
        emails: p.emails,
        phones: p.phones,
        linkedin: p.linkedin,
        npi: p.npi,
        orcid: p.orcid,
        jobs: p.jobs,
        credentials: p.credentials,
        location: p.location,
        specialties: p.specialties,
        headline: p.headline,
        consent: p.consent,
      },
      origins: {
        name: 'json:name',
        emails: 'json:emails',
        phones: 'json:phones',
        linkedinSlug: 'json:linkedin',
        npi: 'json:npi',
        orcid: 'json:orcid',
        jobs: 'json:jobs',
        credentials: 'json:credentials',
        location: 'json:location',
        specialties: 'json:specialties',
        headline: 'json:headline',
        consent: 'json:consent',
      },
    };
  },
  samples: {
    valid: {
      name: { prefix: 'Dr.', given: 'Lena', family: 'Ortiz', suffix: 'MD' },
      emails: ['Lena.Ortiz@example.com'],
      phones: ['+1 (202) 555-0147'],
      jobs: [
        {
          organization: 'Riverside Oncology Institute',
          title: 'Medical oncologist',
          start: '2019-03',
          current: true,
        },
      ],
      credentials: [{ kind: 'board_certification', name: 'Medical Oncology', issuer: 'ABIM' }],
      location: { city: 'Springfield', country: 'US' },
      specialties: ['oncology', 'clinical trials'],
      headline: 'Medical oncologist, Riverside Oncology Institute',
      consent: { lawfulBasis: 'legitimate_interest' },
    },
    invalid: {
      name: { given: 'Hollis', family: 'Example' },
      emails: ['hollis.example@'],
      phones: ['call me maybe'],
      favouriteColour: 'teal',
      consent: { lawfulBasis: 'legitimate_interest' },
    },
  },
};
