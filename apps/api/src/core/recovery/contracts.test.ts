import type { Db, Tx } from '@aptura/db';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  listApplicationCvsInputSchema,
  type ApplicationCv,
  type AttachCvResult,
  type CvContracts,
  type CvIntake,
} from '../../contracts/cv.js';
import {
  staffingCheckInputSchema,
  type AgreedTerms,
  type AssignExpectation,
  type StaffingCheck,
  type StaffingConsent,
  type StaffingOutcome,
  type StaffingService,
} from '../../contracts/staffing.js';
import type { DemoCv, DemoHook, ErasureHook, RecoveryHook } from '../hooks.js';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const expertId = id(1);
const applicationId = id(2);
const projectId = id(3);
const fileId = id(4);
const actorId = id(5);
const terms = {
  rateMinor: 15_000,
  currency: 'GBP',
  rateUnit: 'case',
  hoursPerWeek: null,
  startsOn: '2026-12-14',
} satisfies AgreedTerms;
const consent = {
  id: id(6),
  source: { kind: 'offer', id: id(7) },
  expiresAt: new Date('2026-12-31T00:00:00Z'),
  terms,
} satisfies StaffingConsent;
const expected = { applicationId, consentId: consent.id, terms } satisfies AssignExpectation;
const candidate = { expertId, applicationId, staffingUrl: `/projects/${projectId}/staffing` };

describe('shared contracts', () => {
  it('represents staffing capabilities, blockers and repeat-safe outcomes', () => {
    const ready = {
      ...candidate,
      status: 'can_assign_now',
      consent,
      expected,
      headcount: { active: 2, target: 3 },
    } satisfies StaffingCheck;
    const full = {
      ...ready,
      status: 'not_eligible',
      reason: 'project_full',
      headcount: { active: 3, target: 3 },
    } satisfies StaffingCheck;
    const stageA = { ...candidate, status: 'needs_consent' } satisfies StaffingCheck;
    const stageB = {
      ...candidate,
      status: 'can_invite',
      defaults: { rateMinor: null, currency: 'GBP', rateUnit: 'task' },
    } satisfies StaffingCheck;
    const retry = {
      expertId,
      status: 'already_assigned',
      assignmentId: id(8),
    } satisfies StaffingOutcome;

    expectTypeOf(ready.expected).toExtend<AssignExpectation>();
    expectTypeOf(full).toExtend<StaffingCheck>();
    expectTypeOf(stageA).toExtend<StaffingCheck>();
    expectTypeOf(stageB).toExtend<StaffingCheck>();
    expectTypeOf(retry).toExtend<StaffingOutcome>();
    expectTypeOf<StaffingService['assign']>().parameter(0).toHaveProperty('expected');
    expectTypeOf<StaffingService['invite']>().parameter(0).toHaveProperty('expectedApplicationId');
    expectTypeOf<Omit<typeof ready, 'expected'>>().not.toExtend<StaffingCheck>();
    expectTypeOf<{ kind: 'application'; id: string }>().not.toExtend<StaffingConsent['source']>();
    expectTypeOf<
      Omit<typeof terms, 'rateMinor'> & { rateMinor: null }
    >().not.toExtend<AgreedTerms>();
  });

  it('keeps application evidence independent of parse state and distinguishes unavailable states', () => {
    const application = { applicationId, expertId };
    const examples = {
      available: { ...application, state: 'available', fileId },
      no_cv: { ...application, state: 'no_cv', fileId: null },
      missing: { ...application, state: 'missing', fileId: null },
      erased: { ...application, state: 'erased', fileId: null },
    } satisfies Record<ApplicationCv['state'], ApplicationCv>;
    const attached = { status: 'attached', fileId, parseId: null } satisfies AttachCvResult;
    const refused = { status: 'refused', reason: 'cv_older_file' } satisfies AttachCvResult;

    expectTypeOf(examples.available).toExtend<ApplicationCv>();
    expectTypeOf(attached).toExtend<AttachCvResult>();
    expectTypeOf(refused).toExtend<AttachCvResult>();
    expectTypeOf<CvIntake['accept']>().parameter(0).toEqualTypeOf<Tx>();
    expectTypeOf<CvContracts['getApplicationCv']>().returns.toEqualTypeOf<
      Promise<ApplicationCv | null>
    >();
    expectTypeOf<CvContracts['listApplicationCvs']>().returns.toEqualTypeOf<
      Promise<{ rows: readonly ApplicationCv[]; nextApplicationId: string | null }>
    >();
    expectTypeOf<{
      state: 'available';
      applicationId: string;
      expertId: string;
      fileId: null;
    }>().not.toExtend<ApplicationCv>();
    expectTypeOf<{
      state: 'erased';
      applicationId: string;
      expertId: string;
      fileId: string;
    }>().not.toExtend<ApplicationCv>();
  });

  it('provides the recovery, transactional erasure and demo composition hooks', () => {
    expectTypeOf<RecoveryHook['run']>().parameter(0).toEqualTypeOf<{
      db: Db;
      limit: number;
      signal: AbortSignal;
    }>();
    expectTypeOf<ErasureHook>().parameters.toEqualTypeOf<
      [Tx, { expertId: string; keepSignedContracts: boolean }]
    >();
    expectTypeOf<DemoHook>().toEqualTypeOf<{
      cvContents?(): Promise<readonly DemoCv[]>;
      afterCoreSeed?(input: { db: Db }): Promise<void>;
    }>();
    const demo = {
      fileId,
      contentType: 'application/pdf',
      bytes: new Uint8Array(),
    } satisfies DemoCv;
    expectTypeOf(demo.bytes).toExtend<Uint8Array>();
  });
});

describe('contract input checks', () => {
  it('accepts up to 100 distinct staffing IDs in input order and rejects invalid input', () => {
    const expertIds = Array.from({ length: 100 }, (_, n) => id(300 - n));
    const input = { actorId, projectId, expertIds };
    expect(staffingCheckInputSchema.safeParse(input)).toEqual({ success: true, data: input });
    for (const invalid of [
      { ...input, expertIds: [...expertIds, expertId] },
      { ...input, expertIds: [id(15), id(15).toUpperCase()] },
      { ...input, expertIds: ['invalid'] },
      { ...input, projectId: 'invalid' },
      { ...input, actorId: 'invalid' },
      { ...input, unexpected: true },
    ]) {
      expect(staffingCheckInputSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('validates strict CV pagination with a nullable cursor and limit of 1 to 100', () => {
    for (const input of [
      { afterApplicationId: null, limit: 100 },
      { afterApplicationId: applicationId, limit: 1 },
    ]) {
      expect(listApplicationCvsInputSchema.safeParse(input)).toEqual({
        success: true,
        data: input,
      });
    }
    for (const invalid of [
      { afterApplicationId: 'invalid', limit: 100 },
      { limit: 100 },
      { afterApplicationId: null, limit: '10' },
      { afterApplicationId: null, limit: 1.25 },
      { afterApplicationId: null, limit: 0 },
      { afterApplicationId: null, limit: 101 },
      { afterApplicationId: null, limit: 10, unexpected: true },
    ]) {
      expect(listApplicationCvsInputSchema.safeParse(invalid).success).toBe(false);
    }
  });
});
