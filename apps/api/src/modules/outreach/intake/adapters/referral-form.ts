import { z } from 'zod';
import { readPayload, type IntakeAdapter } from '../adapter.js';

/*
 * A referral form submission. The lawful basis is the candidate's own consent,
 * so the form must say they agreed and when. The referrer's details are
 * checked for shape but never stored: they are someone else's personal data.
 */

const s = (max: number) => z.string().max(max);
const referrer = z.object({ name: s(200), email: s(320) });
const candidate = z.object({
  firstName: s(100),
  lastName: s(100),
  email: s(320).optional(),
  phone: s(40).optional(),
  country: s(60).optional(),
  specialty: s(60).optional(),
  currentEmployer: s(300).optional(),
  currentTitle: s(300).optional(),
  note: s(3000).optional(),
});
const consent = z.object({ candidateAgreed: z.boolean(), agreedAt: s(40), noticeVersion: s(40) });
const schema = z.object({ referrer, candidate, consent });

export const referralFormAdapter: IntakeAdapter = {
  source: 'referral_form',
  version: 'referral_form@1',
  label: 'Referral form',
  description:
    'A referral form submission. The candidate must have agreed to be contacted (consent, with time and notice version). The referrer is not stored.',
  prospectSourceKind: 'referral',
  unknownFields: 'refuse',
  defaultLawfulBasis: 'consent',
  rateLimit: { limit: 30, windowSeconds: 60 },
  signedHttp: false,
  format: 'json',
  map(payload) {
    const read = readPayload(schema, payload, 'refuse', {
      referrer: Object.keys(referrer.shape),
      candidate: Object.keys(candidate.shape),
      consent: Object.keys(consent.shape),
    });
    if (!read.ok) return read;
    const { candidate: c, consent: agreed } = read.value;
    return {
      ok: true,
      stripped: [],
      refused: read.refused,
      draft: {
        name: { given: c.firstName, family: c.lastName },
        emails: [c.email],
        phones: [c.phone],
        jobs: c.currentEmployer
          ? [{ organization: c.currentEmployer, title: c.currentTitle ?? null, current: true }]
          : [],
        specialties: [c.specialty],
        location: c.country ? { country: c.country } : null,
        notes: c.note ?? null,
        consent: {
          lawfulBasis: 'consent',
          consentGiven: agreed.candidateAgreed,
          capturedAt: agreed.agreedAt,
          noticeVersion: agreed.noticeVersion,
        },
      },
      origins: {
        name: 'form:candidate.firstName+lastName',
        emails: 'form:candidate.email',
        phones: 'form:candidate.phone',
        jobs: 'form:candidate.currentEmployer+currentTitle',
        specialties: 'form:candidate.specialty',
        location: 'form:candidate.country',
        notes: 'form:candidate.note',
        consent: 'form:consent',
      },
    };
  },
  samples: {
    valid: {
      referrer: { name: 'Pat Referrer', email: 'pat.referrer@example.com' },
      candidate: {
        firstName: 'siobhán',
        lastName: "o'brien",
        email: 'siobhan.obrien@example.com',
        phone: '087 555 0142',
        country: 'IE',
        specialty: 'Dermatology',
        currentEmployer: 'Brookfall Childrens Hospital',
        currentTitle: 'Consultant dermatologist',
        note: 'Great teacher.‮ Reads well on stage.',
      },
      consent: {
        candidateAgreed: true,
        agreedAt: '2026-11-30T10:15:00Z',
        noticeVersion: 'privacy-2026-10',
      },
    },
    invalid: {
      referrer: { name: 'Pat Referrer', email: 'pat.referrer@example.com' },
      candidate: { firstName: 'Mirela', lastName: 'Example', email: 'mirela@example.com' },
      consent: {
        candidateAgreed: false,
        agreedAt: '2026-11-30T10:15:00Z',
        noticeVersion: 'privacy-2026-10',
      },
    },
  },
};
