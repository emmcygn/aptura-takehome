import { RATE_UNITS } from '@aptura/db/enums';
import { describe, expect, it } from 'vitest';
import type { AgreedTerms, AssignExpectation } from '../../contracts/staffing.js';
import {
  checkAssignment,
  checkPreview,
  checkScope,
  type AssignmentFacts,
  type LockedRows,
  type ScopeFacts,
} from './assignment-check.js';
import {
  agreedTermsSchema,
  assignInputSchema,
  ASSIGNMENT_FIELDS,
  ASSIGNMENT_REFUSAL_REASONS,
  assignmentRefusalSchema,
  assignmentsInputSchema,
  assignmentsReplySchema,
  assignReplySchema,
  exactTimeSchema,
  expectationSchema,
  myAssignmentsInputSchema,
  myAssignmentsReplySchema,
  previewInputSchema,
  previewReplySchema,
  previewResultSchema,
  readyExpertsInputSchema,
  readyExpertsReplySchema,
  savedAssignmentSchema,
} from './assignment-schemas.js';

const uuid = (end: string) => `01900000-0000-7000-8000-${end.padStart(12, '0')}`;
const expertId = uuid('e1');
const projectId = uuid('b1');
const otherProjectId = uuid('b2');
const jobId = uuid('c1');
const applicationId = uuid('a1');
const offerId = uuid('f1');
const consentId = uuid('d1');
const assignmentId = uuid('51');
const unknownId = uuid('ffff');
const testIds = [uuid('71'), uuid('72'), uuid('73')] as const;

/** One exact time, with microseconds either side that a JavaScript date would lose. */
const clock = '2026-03-10T12:00:00.000500Z';
const justBefore = '2026-03-10T12:00:00.000499Z';
const justAfter = '2026-03-10T12:00:00.000501Z';
const later = '2026-04-01T00:00:00.000000Z';

const terms: AgreedTerms = {
  rateMinor: 12_500,
  currency: 'EUR',
  rateUnit: 'hour',
  hoursPerWeek: 10,
  startsOn: '2026-03-15',
};

interface Case {
  clock: string;
  scope: ScopeFacts;
  facts: AssignmentFacts;
  expected: AssignExpectation;
  locked: LockedRows | null;
}
type Change = (value: Case) => Case;
type Consent = AssignmentFacts['consents'][number];
type Offer = AssignmentFacts['offers'][number];
type Application = AssignmentFacts['applications'][number];
type IdentityCheck = AssignmentFacts['identityChecks'][number];
type Msa = AssignmentFacts['msas'][number];

const application: Application = {
  id: applicationId,
  expertId,
  jobId,
  projectId,
  status: 'ready',
  statusChangedAt: '2026-03-01T09:00:00.000001Z',
};
const offer: Offer = {
  id: offerId,
  applicationId,
  projectId,
  status: 'accepted',
  replaced: false,
  terms,
};
const consent: Consent = {
  id: consentId,
  expertId,
  projectId,
  offerId,
  invitationId: null,
  status: 'active',
  expiresAt: later,
  consentGeneration: 2,
  requirementsRevision: 3,
  terms,
};
const identityCheck: IdentityCheck = {
  id: uuid('1d1'),
  status: 'approved',
  completedAt: '2026-02-01T00:00:00.000000Z',
  expiry: { kind: 'at', at: later },
};
const msa: Msa = { status: 'signed', hasSignedAt: true, voided: false, hasPdf: true };

/** An expert who passes every check. Each test changes only what it needs. */
const ready: Case = {
  clock,
  scope: {
    opsUser: { role: 'ops', status: 'active', erased: false },
    projectExists: true,
    expertRole: 'expert',
    assignmentId: null,
  },
  facts: {
    expert: { id: expertId, status: 'active', erased: false, poolStatus: 'active' },
    project: {
      id: projectId,
      status: 'active',
      headcountTarget: 3,
      activeAssignments: 1,
      consentGeneration: 2,
      requirementsRevision: 3,
    },
    applications: [application],
    offers: [offer],
    consents: [consent],
    identityChecks: [identityCheck],
    msas: [msa],
    tests: [{ assessmentId: testIds[0], state: 'passed' }],
    liveHours: 40,
    assignedHours: [],
  },
  expected: { applicationId, consentId, terms },
  locked: { jobId, applicationId, offerIds: [offerId], consentIds: [consentId] },
};

const withScope =
  (change: Partial<ScopeFacts>): Change =>
  (value) => ({ ...value, scope: { ...value.scope, ...change } });
const withFacts =
  (change: Partial<AssignmentFacts>): Change =>
  (value) => ({ ...value, facts: { ...value.facts, ...change } });
const withExpert =
  (change: Partial<AssignmentFacts['expert']>): Change =>
  (value) =>
    withFacts({ expert: { ...value.facts.expert, ...change } })(value);
const withProject =
  (change: Partial<AssignmentFacts['project']>): Change =>
  (value) =>
    withFacts({ project: { ...value.facts.project, ...change } })(value);
const withApplications =
  (change: Partial<Application>): Change =>
  (value) =>
    withFacts({ applications: value.facts.applications.map((row) => ({ ...row, ...change })) })(
      value,
    );
const withOffers =
  (change: Partial<Offer>): Change =>
  (value) =>
    withFacts({ offers: value.facts.offers.map((row) => ({ ...row, ...change })) })(value);
const withConsents =
  (change: Partial<Consent>): Change =>
  (value) =>
    withFacts({ consents: value.facts.consents.map((row) => ({ ...row, ...change })) })(value);
const withExpected =
  (change: Partial<AssignExpectation>): Change =>
  (value) => ({ ...value, expected: { ...value.expected, ...change } });
/** The offer, consent and what ops saw all have the same terms. */
const withTerms =
  (change: Partial<AgreedTerms>): Change =>
  (value) => {
    const next = { ...value.expected.terms, ...change };
    return all(
      withOffers({ terms: next }),
      withConsents({ terms: next }),
      withExpected({ terms: next }),
    )(value);
  };
const withTest =
  (assessmentId: string, state: 'updating' | 'missing'): Change =>
  (value) =>
    withFacts({ tests: [...value.facts.tests, { assessmentId, state }] })(value);
const all =
  (...changes: readonly Change[]): Change =>
  (value) =>
    changes.reduce((current, change) => change(current), value);

/** Puts back a value that TypeScript rules out, such as a status added by a newer release. */
function withBadValue(pick: (value: Case) => object, key: string, bad: unknown): Change {
  return (value) => {
    const copy = structuredClone(value);
    expect(Reflect.set(pick(copy), key, bad)).toBe(true);
    return copy;
  };
}

/**
 * Checks 1-2, then 3-13, as the action will run them. The action must still
 * prove that it takes its locks in between and reads the facts again.
 */
function run(value: Case) {
  return (
    checkScope(value.scope) ??
    checkAssignment(value.facts, value.clock, value.expected, value.locked)
  );
}
const runWith = (...changes: readonly Change[]) => run(all(...changes)(ready));
const preview = (...changes: readonly Change[]) => {
  const value = all(...changes)(ready);
  return checkPreview(value.facts, value.clock);
};

const refused = (check: number, refusal: object) => ({ kind: 'refused', check, refusal });
const notEligible = (check: number, reason: string) =>
  refused(check, { status: 'not_eligible', reason });
const needsConsent = refused(6, { status: 'needs_consent' });
const needsRenewal = (...steps: string[]) => refused(8, { status: 'needs_renewal', steps });
const canSave = {
  kind: 'can_save',
  selection: { applicationId, offerId, consentId, terms },
};

/**
 * Section 1's results in order. Checks 5, 11 and 12 can share a public reason,
 * so each entry also names its private check number.
 */
const results = {
  wrong_role: {
    change: withScope({ opsUser: null }),
    result: { kind: 'error', check: 1, reason: 'wrong_role' },
  },
  not_found: {
    change: withScope({ projectExists: false }),
    result: { kind: 'error', check: 1, reason: 'not_found' },
  },
  already_assigned: {
    change: withScope({ assignmentId }),
    result: refused(2, { status: 'already_assigned', assignmentId }),
  },
  account_inactive: {
    change: withExpert({ status: 'suspended' }),
    result: notEligible(3, 'account_inactive'),
  },
  pool_paused: {
    change: withExpert({ poolStatus: 'paused' }),
    result: notEligible(3, 'pool_paused'),
  },
  pool_blocked: {
    change: withExpert({ poolStatus: 'blocked' }),
    result: notEligible(3, 'pool_blocked'),
  },
  project_not_active: {
    change: withProject({ status: 'paused' }),
    result: notEligible(3, 'project_not_active'),
  },
  no_ready_application: {
    change: withApplications({ status: 'withdrawn' }),
    result: notEligible(4, 'no_ready_application'),
  },
  application_changed: {
    change: withExpected({ applicationId: unknownId }),
    result: notEligible(5, 'selection_changed'),
  },
  needs_consent: { change: withConsents({ expiresAt: clock }), result: needsConsent },
  terms_unavailable: {
    change: withTerms({ currency: 'XXX' }),
    result: notEligible(7, 'terms_unavailable'),
  },
  needs_renewal: {
    change: withFacts({ identityChecks: [] }),
    result: needsRenewal('identity'),
  },
  result_updating: {
    change: withTest(testIds[1], 'updating'),
    result: notEligible(9, 'result_updating'),
  },
  needs_test: {
    change: withTest(testIds[2], 'missing'),
    result: refused(9, { status: 'needs_test', assessmentIds: [testIds[2]] }),
  },
  hours_unavailable: {
    change: withFacts({ liveHours: 9 }),
    result: notEligible(10, 'hours_unavailable'),
  },
  terms_changed: {
    change: (value: Case) =>
      withExpected({
        terms: { ...value.expected.terms, rateMinor: value.expected.terms.rateMinor + 1 },
      })(value),
    result: notEligible(11, 'terms_changed'),
  },
  consent_changed: {
    change: withExpected({ consentId: unknownId }),
    result: notEligible(11, 'selection_changed'),
  },
  // Forced: nothing here reads or locks a row. The real action and its races
  // must prove when this can happen.
  forced_link_mismatch: {
    change: (value: Case) => ({ ...value, locked: null }),
    result: notEligible(12, 'selection_changed'),
  },
  project_full: {
    change: withProject({ activeAssignments: 3 }),
    result: notEligible(13, 'project_full'),
  },
} satisfies Record<string, { change: Change; result: object }>;

type Name = keyof typeof results;
const order = Object.keys(results).filter((name): name is Name => Object.hasOwn(results, name));

/** The orchestrator approved only these two. Each result is still tested alone. */
const impossible: ReadonlySet<string> = new Set([
  // The project and expert foreign keys need both records, and the expert must be an expert.
  'not_found/already_assigned',
  // An expert has one pool status.
  'pool_paused/pool_blocked',
]);
const neighbours = order
  .slice(1)
  .map((name, index): readonly [Name, Name] => [order[index] ?? name, name]);
const required = neighbours.filter(([first, second]) => !impossible.has(`${first}/${second}`));

/** At least one pair that isn't next to each other for every check. */
const distant: readonly (readonly [Name, Name])[] = [
  ['wrong_role', 'already_assigned'],
  ['not_found', 'account_inactive'],
  ['already_assigned', 'project_not_active'],
  ['account_inactive', 'pool_blocked'],
  ['pool_paused', 'project_not_active'],
  ['pool_blocked', 'no_ready_application'],
  ['project_not_active', 'needs_consent'],
  ['no_ready_application', 'needs_test'],
  ['application_changed', 'consent_changed'],
  ['needs_consent', 'needs_renewal'],
  ['terms_unavailable', 'hours_unavailable'],
  ['needs_renewal', 'needs_test'],
  ['result_updating', 'terms_changed'],
  ['needs_test', 'project_full'],
  ['hours_unavailable', 'consent_changed'],
  ['terms_changed', 'forced_link_mismatch'],
  ['consent_changed', 'project_full'],
];

describe('results and order', () => {
  it('allows only someone who passes every check, with the exact rows that were locked', () => {
    expect(run(ready)).toEqual(canSave);
  });

  it.each(order)('gives %s on its own, with its own check number', (name) => {
    expect(runWith(results[name].change)).toEqual(results[name].result);
  });

  it('leaves out only the two approved pairs', () => {
    expect(order).toHaveLength(19);
    expect(required).toHaveLength(16);
    expect(
      neighbours
        .map(([first, second]) => `${first}/${second}`)
        .filter((pair) => impossible.has(pair)),
    ).toEqual([...impossible]);
  });

  it.each(required)('%s comes before its neighbour %s', (first, second) => {
    const { change, result } = results[first];
    expect(runWith(change, results[second].change)).toEqual(result);
    expect(runWith(results[second].change, change)).toEqual(result);
  });

  it.each(distant)('%s comes before the later result %s', (first, second) => {
    expect(order.indexOf(second) - order.indexOf(first)).toBeGreaterThan(1);
    const { change, result } = results[first];
    expect(runWith(change, results[second].change)).toEqual(result);
    expect(runWith(results[second].change, change)).toEqual(result);
  });

  it('tells the three selection_changed results apart only in the private result', () => {
    const found = [
      runWith(results.application_changed.change),
      runWith(results.consent_changed.change),
      runWith(results.forced_link_mismatch.change),
    ];
    expect(found.map(({ kind }) => kind)).toEqual(['refused', 'refused', 'refused']);
    expect(found.map((result) => ('check' in result ? result.check : null))).toEqual([5, 11, 12]);
    for (const result of found) {
      expect('refusal' in result ? result.refusal : null).toEqual({
        status: 'not_eligible',
        reason: 'selection_changed',
      });
    }
  });
});

describe('checks 1-3: people and project', () => {
  it.each([
    ['missing', null],
    ['an expert', { role: 'expert', status: 'active', erased: false }],
    ['suspended', { role: 'ops', status: 'suspended', erased: false }],
    ['deactivated', { role: 'ops', status: 'deactivated', erased: false }],
    ['erased', { role: 'ops', status: 'active', erased: true }],
  ] as const)('refuses an ops user who is %s', (_, opsUser) => {
    expect(runWith(withScope({ opsUser }))).toEqual(results.wrong_role.result);
  });

  it.each([
    ['the project is missing', { projectExists: false }],
    ['the expert is missing', { expertRole: null }],
    ["the person isn't an expert", { expertRole: 'ops' }],
  ] as const)('says not_found when %s', (_, scope) => {
    expect(runWith(withScope(scope))).toEqual(results.not_found.result);
  });

  it('returns a saved assignment whatever details were sent', () => {
    expect(
      runWith(
        results.already_assigned.change,
        results.application_changed.change,
        results.terms_changed.change,
        results.consent_changed.change,
        results.forced_link_mismatch.change,
      ),
    ).toEqual(results.already_assigned.result);
  });

  it.each([{ status: 'suspended' }, { status: 'deactivated' }, { erased: true }] as const)(
    'says account_inactive for %j',
    (change) => {
      expect(runWith(withExpert(change))).toEqual(results.account_inactive.result);
    },
  );

  it.each(['draft', 'paused', 'completed', 'archived'] as const)(
    'refuses a project that is %s',
    (status) => {
      expect(runWith(withProject({ status }))).toEqual(results.project_not_active.result);
    },
  );
});

describe('checks 4-5: the application', () => {
  const second: Application = { ...application, id: uuid('a2'), jobId: uuid('c2') };

  it('uses the newest ready application here, to the microsecond, then the highest ID', () => {
    const newer = { ...second, id: uuid('a0'), statusChangedAt: '2026-03-01T09:00:00.000002Z' };
    for (const applications of [
      [application, newer],
      [newer, application],
      [application, second],
      [second, application],
    ]) {
      expect(runWith(withFacts({ applications }))).toEqual(notEligible(5, 'selection_changed'));
    }
    const older = { ...second, statusChangedAt: '2026-03-01T09:00:00.000000Z' };
    expect(runWith(withFacts({ applications: [older, application] }))).toEqual(canSave);
  });

  it.each([
    'draft',
    'submitted',
    'in_assessment',
    'passed',
    'declined',
    'offered',
    'onboarding',
    'staffed',
    'withdrawn',
  ] as const)("doesn't use an application that is %s", (status) => {
    expect(runWith(withApplications({ status }))).toEqual(results.no_ready_application.result);
  });

  it('prefers an older application here to a newer one for another project', () => {
    const elsewhere = { ...second, projectId: otherProjectId, statusChangedAt: later };
    expect(runWith(withFacts({ applications: [elsewhere, application] }))).toEqual(canSave);
  });

  it.each([otherProjectId, null])(
    'uses a fallback for project %s only to choose the refusal',
    (fallbackProjectId) => {
      const fallback = withApplications({ projectId: fallbackProjectId });
      expect(runWith(fallback)).toEqual(needsConsent);
      expect(preview(fallback)).toEqual(needsConsent);
      expect(runWith(fallback, results.application_changed.change)).toEqual(
        notEligible(5, 'selection_changed'),
      );
    },
  );

  it('chooses the newest fallback', () => {
    const older = { ...application, projectId: otherProjectId };
    const newer = { ...second, projectId: null, statusChangedAt: later };
    const fallbacks = withFacts({ applications: [older, newer] });
    expect(runWith(fallbacks)).toEqual(notEligible(5, 'selection_changed'));
    expect(runWith(fallbacks, withExpected({ applicationId: newer.id }))).toEqual(needsConsent);
  });

  it("gives the same reply for an unknown application and another expert's", () => {
    const theirs = { ...second, expertId: uuid('e2'), statusChangedAt: later };
    const withTheirs = withFacts({ applications: [application, theirs] });
    const unlocked = results.forced_link_mismatch.change;
    const unknown = runWith(withTheirs, withExpected({ applicationId: unknownId }), unlocked);
    const other = runWith(withTheirs, withExpected({ applicationId: theirs.id }), unlocked);
    expect(unknown).toEqual(notEligible(5, 'selection_changed'));
    expect(other).toEqual(unknown);
    expect(runWith(withTheirs)).toEqual(canSave);
    expect(runWith(withFacts({ applications: [theirs] }))).toEqual(
      results.no_ready_application.result,
    );
  });
});

describe('check 6: consent', () => {
  it.each([
    ['1 µs before it expires', justAfter, canSave],
    ['as it expires', clock, needsConsent],
    ['1 µs after it expires', justBefore, needsConsent],
  ])('handles consent %s', (_, expiresAt, result) => {
    expect(runWith(withConsents({ expiresAt }))).toEqual(result);
  });

  it('allows a start date until the end of that UTC day', () => {
    const at = (time: string): Change => all(withTerms({ startsOn: '2026-03-10' }), atTime(time));
    const atTime =
      (time: string): Change =>
      (value) => ({ ...value, clock: time });
    expect(runWith(at('2026-03-10T23:59:59.999999Z'))).toMatchObject({ kind: 'can_save' });
    expect(runWith(at('2026-03-11T00:00:00.000000Z'))).toEqual(needsConsent);
    expect(runWith(withTerms({ startsOn: null }))).toMatchObject({ kind: 'can_save' });
  });

  it.each<[string, Change]>([
    ['there is none', withFacts({ consents: [] })],
    ['it was used', withConsents({ status: 'used' })],
    ['it expired', withConsents({ status: 'expired' })],
    ['it was withdrawn', withConsents({ status: 'withdrawn' })],
    ['it was cancelled', withConsents({ status: 'cancelled' })],
    ['the project was paused since', withConsents({ consentGeneration: 1 })],
    ['its pause version is too new', withConsents({ consentGeneration: 3 })],
    ['the tests changed since', withConsents({ requirementsRevision: 2 })],
    ['its test version is too new', withConsents({ requirementsRevision: 4 })],
    ["it is another expert's", withConsents({ expertId: uuid('e2') })],
    ['it is for another project', withConsents({ projectId: otherProjectId })],
    ['it came from an invitation', withConsents({ offerId: null, invitationId: uuid('99') })],
    ['it has an offer and an invitation', withConsents({ invitationId: uuid('99') })],
    ['its offer is missing', withFacts({ offers: [] })],
    ['it names a different offer', withConsents({ offerId: unknownId })],
    ['its offer was replaced', withOffers({ replaced: true })],
    ['its offer is for another application', withOffers({ applicationId: uuid('a2') })],
    ['its offer is for another project', withOffers({ projectId: otherProjectId })],
    ['its offer has no project', withOffers({ projectId: null })],
    ['it has a different rate', withOffers({ terms: { ...terms, rateMinor: 1 } })],
    ['it has a different currency', withOffers({ terms: { ...terms, currency: 'GBP' } })],
    ['it has a different unit', withOffers({ terms: { ...terms, rateUnit: 'day' } })],
    ['it has different hours', withOffers({ terms: { ...terms, hoursPerWeek: null } })],
    ['it has a different start date', withOffers({ terms: { ...terms, startsOn: null } })],
    [
      'there are two usable ones',
      withFacts({ consents: [consent, { ...consent, id: uuid('d2') }] }),
    ],
  ])("doesn't use consent when %s", (_, change) => {
    expect(runWith(change)).toEqual(needsConsent);
    expect(preview(change)).toEqual(needsConsent);
  });

  it.each(['draft', 'sent', 'declined', 'expired', 'withdrawn'] as const)(
    "doesn't use consent to an offer that is %s",
    (status) => {
      expect(runWith(withOffers({ status }))).toEqual(needsConsent);
    },
  );

  it('finds the one matching pair among several offers and consents', () => {
    const oldOffer: Offer = {
      ...offer,
      id: uuid('f2'),
      replaced: true,
      terms: { ...terms, rateMinor: 1 },
    };
    const rows = withFacts({
      offers: [oldOffer, offer, { ...offer, id: uuid('f3'), status: 'withdrawn' }],
      consents: [
        { ...consent, id: uuid('d2'), offerId: oldOffer.id, status: 'cancelled' },
        consent,
        { ...consent, id: uuid('d3'), projectId: otherProjectId },
      ],
    });
    expect(runWith(rows)).toEqual(canSave);
  });

  it("doesn't join a usable consent to a different accepted offer", () => {
    const rows = withFacts({
      offers: [
        { ...offer, replaced: true },
        { ...offer, id: uuid('f2') },
      ],
    });
    expect(runWith(rows)).toEqual(needsConsent);
  });
});

describe('checks 7-9: pay, proof and tests', () => {
  it.each(RATE_UNITS)('accepts pay per %s', (rateUnit) => {
    expect(runWith(withTerms({ rateUnit }))).toMatchObject({
      kind: 'can_save',
      selection: { terms: { rateUnit } },
    });
  });

  it.each([
    { rateMinor: -1 },
    { rateMinor: 1.5 },
    { rateMinor: 2_147_483_648 },
    { currency: 'eur' },
    { currency: 'XXX' },
    { hoursPerWeek: 169 },
  ])('refuses saved terms with %j', (change) => {
    expect(runWith(withTerms(change))).toEqual(results.terms_unavailable.result);
    expect(preview(withTerms(change))).toEqual(results.terms_unavailable.result);
  });

  it.each<[string, AssignmentFacts['identityChecks'][number]['expiry'], object]>([
    ['1 µs before it expires', { kind: 'at', at: justAfter }, canSave],
    ['as it expires', { kind: 'at', at: clock }, needsRenewal('identity')],
    ['1 µs after it expires', { kind: 'at', at: justBefore }, needsRenewal('identity')],
    ['that never expires', { kind: 'never' }, canSave],
  ])('handles an identity check %s', (_, expiry, result) => {
    expect(runWith(withFacts({ identityChecks: [{ ...identityCheck, expiry }] }))).toEqual(result);
  });

  it('uses the newest decided identity check, to the microsecond, then the highest ID', () => {
    const rejected: IdentityCheck = {
      ...identityCheck,
      id: uuid('1d2'),
      status: 'rejected',
      completedAt: '2026-02-01T00:00:00.000001Z',
    };
    const sameTime = { ...rejected, completedAt: identityCheck.completedAt };
    const older = { ...rejected, completedAt: '2026-01-31T23:59:59.999999Z' };
    const withCheck = (row: IdentityCheck) => [
      runWith(withFacts({ identityChecks: [identityCheck, row] })),
      runWith(withFacts({ identityChecks: [row, identityCheck] })),
    ];
    expect(withCheck(rejected)).toEqual([needsRenewal('identity'), needsRenewal('identity')]);
    expect(withCheck(sameTime)).toEqual([needsRenewal('identity'), needsRenewal('identity')]);
    expect(withCheck({ ...sameTime, id: uuid('1d0') })).toEqual([canSave, canSave]);
    expect(withCheck(older)).toEqual([canSave, canSave]);
  });

  it.each(['pending', 'expired', 'cancelled'] as const)(
    'ignores a newer identity check that is %s, and never accepts it alone',
    (status) => {
      const undecided: IdentityCheck = { ...identityCheck, id: uuid('1d2'), status };
      expect(runWith(withFacts({ identityChecks: [undecided, identityCheck] }))).toEqual(canSave);
      expect(runWith(withFacts({ identityChecks: [undecided] }))).toEqual(needsRenewal('identity'));
    },
  );

  it.each<Partial<Msa>>([
    { status: 'draft' },
    { status: 'sent' },
    { status: 'declined' },
    { status: 'voided' },
    { hasSignedAt: false },
    { voided: true },
    { hasPdf: false },
  ])("doesn't accept an MSA with %j", (change) => {
    const unusable = { ...msa, ...change };
    expect(runWith(withFacts({ msas: [unusable] }))).toEqual(needsRenewal('contract'));
    expect(runWith(withFacts({ msas: [unusable, msa] }))).toEqual(canSave);
  });

  it('names all missing proof once, identity first', () => {
    expect(runWith(withFacts({ identityChecks: [], msas: [] }))).toEqual(
      needsRenewal('identity', 'contract'),
    );
  });

  it('allows no required tests, and lists every missing one', () => {
    expect(runWith(withFacts({ tests: [] }))).toEqual(canSave);
    expect(runWith(withTest(testIds[1], 'missing'), withTest(testIds[2], 'missing'))).toEqual(
      refused(9, { status: 'needs_test', assessmentIds: [testIds[1], testIds[2]] }),
    );
  });
});

describe('check 10: weekly hours', () => {
  const full = results.hours_unavailable.result;
  it.each<[string, number | null, readonly (number | null)[], number | null, object]>([
    ['under the live hours', 31, [20], 10, { kind: 'can_save' }],
    ['equal to the live hours', 30, [20], 10, { kind: 'can_save' }],
    ['1 over the live hours', 29, [20], 10, full],
    ['over them across several assignments', 40, [20, 11], 10, full],
    ['live hours unknown', null, [168, 168], 168, { kind: 'can_save' }],
    ['unknown assignment hours left out', 30, [null, 20, null], 10, { kind: 'can_save' }],
    ["unknown assignment hours don't hide too many", 29, [null, 20], 10, full],
    ['unknown offer hours left out', 20, [20], null, { kind: 'can_save' }],
    ["unknown offer hours don't hide too many", 19, [20], null, full],
    ['no live hours and nothing known', 0, [null], null, { kind: 'can_save' }],
    ['no live hours and a known offer', 0, [], 1, full],
  ])('%s', (_, liveHours, assignedHours, hoursPerWeek, result) => {
    const change = all(withFacts({ liveHours, assignedHours }), withTerms({ hoursPerWeek }));
    expect(runWith(change)).toMatchObject(result);
  });
});

describe('checks 11-13: what ops saw, the locks and the limit', () => {
  it.each<Partial<AgreedTerms>>([
    { rateMinor: 1 },
    { currency: 'GBP' },
    { rateUnit: 'day' },
    { hoursPerWeek: 11 },
    { hoursPerWeek: null },
    { startsOn: '2026-03-16' },
    { startsOn: null },
  ])('says terms_changed when ops saw %j', (change) => {
    expect(runWith(withExpected({ terms: { ...terms, ...change } }))).toEqual(
      results.terms_changed.result,
    );
  });

  // Forced, like the one above. Only real locked rows can prove these.
  it.each<[string, Partial<LockedRows>]>([
    ['job', { jobId: unknownId }],
    ['application', { applicationId: unknownId }],
    ['offer', { offerIds: [unknownId] }],
    ['offers', { offerIds: [] }],
    ['consent', { consentIds: [unknownId] }],
    ['consents', { consentIds: [] }],
  ])("forced: refuses when the chosen %s isn't what was locked", (_, change) => {
    const locked = { jobId, applicationId, offerIds: [offerId], consentIds: [consentId] };
    expect(run({ ...ready, locked: { ...locked, ...change } })).toEqual(
      results.forced_link_mismatch.result,
    );
  });

  it.each(order.slice(0, order.indexOf('forced_link_mismatch')))(
    "forced: a locked link that doesn't match never hides %s",
    (name) => {
      expect(runWith(results.forced_link_mismatch.change, results[name].change)).toEqual(
        results[name].result,
      );
    },
  );

  it.each([
    [1, 0, { kind: 'can_save' }],
    [1, 1, results.project_full.result],
    [1, 2, results.project_full.result],
    [null, 500, { kind: 'can_save' }],
  ])('with limit %s and %i active assignments', (headcountTarget, activeAssignments, result) => {
    expect(runWith(withProject({ headcountTarget, activeAssignments }))).toMatchObject(result);
  });
});

describe('unknown and bad states', () => {
  it.each<[string, Change, object]>([
    [
      'ops role',
      withBadValue(({ scope }) => scope.opsUser ?? {}, 'role', 'admin'),
      results.wrong_role.result,
    ],
    [
      'ops erased flag',
      withBadValue(({ scope }) => scope.opsUser ?? {}, 'erased', undefined),
      results.wrong_role.result,
    ],
    [
      'project flag',
      withBadValue(({ scope }) => scope, 'projectExists', undefined),
      results.not_found.result,
    ],
    [
      'account status',
      withBadValue(({ facts }) => facts.expert, 'status', 'new'),
      results.account_inactive.result,
    ],
    [
      'erased flag',
      withBadValue(({ facts }) => facts.expert, 'erased', undefined),
      results.account_inactive.result,
    ],
    [
      'pool status',
      withBadValue(({ facts }) => facts.expert, 'poolStatus', 'new'),
      results.pool_blocked.result,
    ],
    [
      'project status',
      withBadValue(({ facts }) => facts.project, 'status', 'new'),
      results.project_not_active.result,
    ],
    [
      'application time',
      withApplications({ statusChangedAt: 'infinity' }),
      results.no_ready_application.result,
    ],
    ['consent time', withConsents({ expiresAt: 'infinity' }), needsConsent],
    [
      'consent time without microseconds',
      withConsents({ expiresAt: '2027-01-01T00:00:00Z' }),
      needsConsent,
    ],
    [
      'missing consent time',
      withBadValue(({ facts }) => facts.consents[0] ?? {}, 'expiresAt', null),
      needsConsent,
    ],
    ['start date', withTerms({ startsOn: 'infinity' }), needsConsent],
    [
      'project version',
      all(withProject({ consentGeneration: NaN }), withConsents({ consentGeneration: NaN })),
      needsConsent,
    ],
    [
      'missing project version',
      all(
        withBadValue(({ facts }) => facts.project, 'requirementsRevision', undefined),
        withBadValue(({ facts }) => facts.consents[0] ?? {}, 'requirementsRevision', undefined),
      ),
      needsConsent,
    ],
    [
      'replaced flag',
      withBadValue(({ facts }) => facts.offers[0] ?? {}, 'replaced', undefined),
      needsConsent,
    ],
    [
      'pay unit',
      all(
        withBadValue(({ facts }) => facts.offers[0]?.terms ?? {}, 'rateUnit', 'week'),
        withBadValue(({ facts }) => facts.consents[0]?.terms ?? {}, 'rateUnit', 'week'),
      ),
      results.terms_unavailable.result,
    ],
    [
      'identity expiry that had no text',
      withBadValue(({ facts }) => facts.identityChecks[0]?.expiry ?? {}, 'at', null),
      needsRenewal('identity'),
    ],
    [
      'identity expiry kind',
      withBadValue(({ facts }) => facts.identityChecks[0]?.expiry ?? {}, 'kind', 'new'),
      needsRenewal('identity'),
    ],
    [
      'decided identity check with no time, even beside a good one',
      withFacts({
        identityChecks: [
          identityCheck,
          { ...identityCheck, id: uuid('1d2'), status: 'rejected', completedAt: null },
        ],
      }),
      needsRenewal('identity'),
    ],
    [
      'MSA voided flag',
      withBadValue(({ facts }) => facts.msas[0] ?? {}, 'voided', undefined),
      needsRenewal('contract'),
    ],
    [
      'test state',
      withBadValue(({ facts }) => facts.tests[0] ?? {}, 'state', 'new'),
      refused(9, { status: 'needs_test', assessmentIds: [testIds[0]] }),
    ],
    ['live hours', withFacts({ liveHours: NaN }), results.hours_unavailable.result],
    [
      'version 0',
      all(withProject({ consentGeneration: 0 }), withConsents({ consentGeneration: 0 })),
      needsConsent,
    ],
    [
      'version too large to be exact',
      all(
        withProject({ requirementsRevision: 2 ** 53 }),
        withConsents({ requirementsRevision: 2 ** 53 }),
      ),
      needsConsent,
    ],
    [
      'limit and count too large to be exact',
      withProject({ headcountTarget: 2 ** 53 + 2, activeAssignments: 2 ** 53 }),
      results.project_full.result,
    ],
    [
      'infinite identity expiry',
      withFacts({ identityChecks: [{ ...identityCheck, expiry: { kind: 'at', at: 'infinity' } }] }),
      needsRenewal('identity'),
    ],
    [
      'identity expiry without microseconds',
      withFacts({
        identityChecks: [{ ...identityCheck, expiry: { kind: 'at', at: '2027-01-01T00:00:00Z' } }],
      }),
      needsRenewal('identity'),
    ],
    ['endless hours', withFacts({ liveHours: Infinity }), results.hours_unavailable.result],
    ['endless limit', withProject({ headcountTarget: Infinity }), results.project_full.result],
    ['part count', withProject({ activeAssignments: 0.5 }), results.project_full.result],
    ['negative hours', withFacts({ assignedHours: [-20] }), results.hours_unavailable.result],
    [
      'hours that are not a number',
      withFacts({ assignedHours: [NaN] }),
      results.hours_unavailable.result,
    ],
    ['limit', withProject({ headcountTarget: NaN }), results.project_full.result],
    ['count', withProject({ activeAssignments: NaN }), results.project_full.result],
    ['negative count', withProject({ activeAssignments: -1 }), results.project_full.result],
  ])('refuses a bad %s', (_, change, result) => {
    expect(runWith(change)).toEqual(result);
  });

  it.each(['', 'now', '2026-03-10T12:00:00.000Z', '2026-03-10 12:00:00.000500+00', 'infinity'])(
    'throws rather than decide with the time %j',
    (time) => {
      expect(() => run({ ...ready, clock: time })).toThrow('exact');
      expect(() => checkPreview(ready.facts, time)).toThrow('exact');
    },
  );

  it.each(['new', undefined])(
    'does not let an older approval hide a newer identity check with status %j',
    (status) => {
      const newer = { ...identityCheck, id: uuid('1d2'), completedAt: justBefore };
      expect(Reflect.set(newer, 'status', status)).toBe(true);
      for (const identityChecks of [
        [identityCheck, newer],
        [newer, identityCheck],
        [identityCheck, { ...newer, completedAt: null }],
      ]) {
        expect(runWith(withFacts({ identityChecks }))).toEqual(needsRenewal('identity'));
        expect(preview(withFacts({ identityChecks }))).toEqual(needsRenewal('identity'));
      }
    },
  );

  it.each([-1, 0.5, 168.5, 169, 2 ** 53])('refuses live hours of %d', (liveHours) => {
    const change = all(withFacts({ liveHours }), withTerms({ hoursPerWeek: null }));
    expect(runWith(change)).toEqual(results.hours_unavailable.result);
    expect(preview(change)).toEqual(results.hours_unavailable.result);
  });

  it.each([0, 0.5, 1.5, -1, 169, 2 ** 53, Infinity, NaN])(
    'refuses assigned hours of %d, even if the live hours are unknown',
    (hours) => {
      for (const liveHours of [null, 168]) {
        for (const assignedHours of [[hours], [null, 1, hours], [hours, -hours]]) {
          const change = withFacts({ liveHours, assignedHours });
          expect(runWith(change)).toEqual(results.hours_unavailable.result);
          expect(preview(change)).toEqual(results.hours_unavailable.result);
        }
      }
    },
  );

  it('allows hours at both limits', () => {
    const unknown = withTerms({ hoursPerWeek: null });
    for (const [liveHours, assignedHours] of [
      [0, []],
      [1, [1]],
      [168, [168]],
      [null, [1, 168]],
    ] as const) {
      expect(runWith(withFacts({ liveHours, assignedHours }), unknown)).toMatchObject({
        kind: 'can_save',
      });
    }
  });
});

describe('IDs and rows', () => {
  type Field = { name: string; pick: (value: Case) => object; key: string };
  const field = (name: string, pick: Field['pick'], key: string): Field => ({ name, pick, key });
  const expertField = field('expert', ({ facts }) => facts.expert, 'id');
  const projectField = field('project', ({ facts }) => facts.project, 'id');
  const applicationField = (key: string) =>
    field(`application ${key}`, ({ facts }) => facts.applications[0] ?? {}, key);
  const offerField = (key: string) =>
    field(`offer ${key}`, ({ facts }) => facts.offers[0] ?? {}, key);
  const consentField = (key: string) =>
    field(`consent ${key}`, ({ facts }) => facts.consents[0] ?? {}, key);
  const expectedField = (key: string) => field(`expected ${key}`, ({ expected }) => expected, key);
  const lockedField = (key: string) => field(`locked ${key}`, ({ locked }) => locked ?? {}, key);
  const lockedOffer = field('locked offer', ({ locked }) => locked?.offerIds ?? [], '0');
  const lockedConsent = field('locked consent', ({ locked }) => locked?.consentIds ?? [], '0');

  const requiredFacts = [
    expertField,
    projectField,
    ...['id', 'expertId', 'jobId'].map(applicationField),
    ...['id', 'applicationId'].map(offerField),
    ...['id', 'expertId', 'projectId'].map(consentField),
    field('identity check', ({ facts }) => facts.identityChecks[0] ?? {}, 'id'),
    field('test', ({ facts }) => facts.tests[0] ?? {}, 'assessmentId'),
  ];
  const requiredByAction = [
    ...['applicationId', 'consentId'].map(expectedField),
    ...['jobId', 'applicationId'].map(lockedField),
    lockedOffer,
    lockedConsent,
  ];
  const nullable = [
    applicationField('projectId'),
    offerField('projectId'),
    ...['offerId', 'invitationId'].map(consentField),
  ];
  const badIds = [undefined, '', 'not-an-id', uuid('abc').toUpperCase(), ` ${uuid('abc')}`];
  const set = ({ pick, key }: Field, value: unknown) => withBadValue(pick, key, value);
  const badId = /^A required ID is missing or invalid$/;
  const repeatedRow = /^A row appears more than once$/;

  it.each(
    [...requiredFacts, ...requiredByAction].flatMap((item) =>
      [...badIds, null].map((bad) => ({ ...item, bad })),
    ),
  )('throws if the $name ID is $bad', ({ bad, ...item }) => {
    expect(() => runWith(set(item, bad))).toThrow(badId);
  });

  it.each(nullable.flatMap((item) => badIds.map((bad) => ({ ...item, bad }))))(
    'throws if the $name ID, which can be null, is $bad',
    ({ bad, ...item }) => {
      expect(() => runWith(set(item, bad))).toThrow(badId);
      expect(() => preview(set(item, bad))).toThrow(badId);
    },
  );

  it.each(requiredFacts)('preview throws if the $name ID is missing or invalid', (item) => {
    for (const bad of [...badIds, null]) expect(() => preview(set(item, bad))).toThrow(badId);
  });

  it.each(nullable)('allows null for the $name ID', (item) => {
    expect(() => runWith(set(item, null))).not.toThrow();
    expect(() => preview(set(item, null))).not.toThrow();
  });

  const links: [string, Field[]][] = [
    ['expert', [expertField, applicationField('expertId'), consentField('expertId')]],
    [
      'project',
      [
        projectField,
        applicationField('projectId'),
        offerField('projectId'),
        consentField('projectId'),
      ],
    ],
    ['job', [applicationField('jobId'), lockedField('jobId')]],
    [
      'application',
      [
        applicationField('id'),
        offerField('applicationId'),
        expectedField('applicationId'),
        lockedField('applicationId'),
      ],
    ],
    ['offer', [offerField('id'), consentField('offerId'), lockedOffer]],
    ['consent', [consentField('id'), expectedField('consentId'), lockedConsent]],
  ];
  it.each(
    links.flatMap(([name, fields]) => [undefined, null, ''].map((bad) => ({ name, fields, bad }))),
  )('never matches $name IDs that are all $bad', ({ fields, bad }) => {
    expect(() => runWith(...fields.map((item) => set(item, bad)))).toThrow(badId);
  });

  it.each(['', undefined, 'not-an-id'])('throws if the saved assignment ID is %j', (bad) => {
    expect(() => runWith(withBadValue(({ scope }) => scope, 'assignmentId', bad))).toThrow(badId);
  });

  it('checks locked IDs even when an earlier result would refuse', () => {
    const change = all(results.account_inactive.change, set(lockedField('jobId'), undefined));
    expect(() => runWith(change)).toThrow(badId);
    expect(runWith(results.forced_link_mismatch.change)).toEqual(
      results.forced_link_mismatch.result,
    );
  });

  const test = { assessmentId: testIds[0], state: 'passed' } as const;
  const updating = { ...test, state: 'updating' } as const;
  const repeated: [string, Partial<AssignmentFacts>, Partial<AssignmentFacts>][] = [
    [
      'application',
      { applications: [application, { ...application, status: 'withdrawn' }] },
      { applications: [application, application] },
    ],
    ['offer', { offers: [offer, { ...offer, replaced: true }] }, { offers: [offer, offer] }],
    [
      'consent',
      { consents: [consent, { ...consent, status: 'used' }] },
      { consents: [consent, consent] },
    ],
    [
      'identity check',
      { identityChecks: [identityCheck, { ...identityCheck, status: 'rejected' }] },
      { identityChecks: [identityCheck, identityCheck] },
    ],
    ['test', { tests: [test, updating] }, { tests: [test, test] }],
  ];
  it.each(repeated)('throws if one %s appears twice, in either order', (_, different, same) => {
    const reversed: Partial<AssignmentFacts> = {
      ...(different.applications && { applications: different.applications.toReversed() }),
      ...(different.offers && { offers: different.offers.toReversed() }),
      ...(different.consents && { consents: different.consents.toReversed() }),
      ...(different.identityChecks && { identityChecks: different.identityChecks.toReversed() }),
      ...(different.tests && { tests: different.tests.toReversed() }),
    };
    for (const facts of [different, reversed, same]) {
      expect(() => runWith(withFacts(facts))).toThrow(repeatedRow);
      expect(() => preview(withFacts(facts))).toThrow(repeatedRow);
    }
  });

  it.each([
    { offerIds: [offerId, offerId] },
    { offerIds: [offerId, unknownId, offerId] },
    { consentIds: [consentId, consentId] },
    { consentIds: [consentId, unknownId, consentId] },
  ])('throws if a locked row appears twice in %j', (change) => {
    const locked = { jobId, applicationId, offerIds: [offerId], consentIds: [consentId] };
    expect(() => run({ ...ready, locked: { ...locked, ...change } })).toThrow(repeatedRow);
  });
});

describe('preview', () => {
  it('gives what ops must confirm, and never a result that can be saved', () => {
    expect(preview()).toEqual({ kind: 'can_assign', expected: ready.expected });
  });

  /** A preview isn't given the values these change, so they can't test it. */
  const notGiven: readonly Name[] = [
    'wrong_role',
    'not_found',
    'already_assigned',
    'application_changed',
    'terms_changed',
    'consent_changed',
    'forced_link_mismatch',
  ];

  it.each(order.filter((name) => !notGiven.includes(name)))(
    'gives the same refusal as the action for %s',
    (name) => {
      expect(preview(results[name].change)).toEqual(results[name].result);
    },
  );
});

const saved = {
  assignmentId,
  jobTitle: 'Reviewer',
  terms,
  assignedAt: clock,
};
const unsaved = { assignmentId, jobTitle: null, terms: null, assignedAt: null };
const refusals = {
  needs_consent: { status: 'needs_consent' },
  needs_renewal: { status: 'needs_renewal', steps: ['identity', 'contract'] },
  needs_test: { status: 'needs_test', assessmentIds: [...testIds] },
  not_eligible: { status: 'not_eligible', reason: 'project_full' },
};
const assignReplies = {
  assigned: { expertId, status: 'assigned', assignmentId },
  already_assigned: { expertId, status: 'already_assigned', assignmentId },
  needs_consent: { expertId, ...refusals.needs_consent },
  needs_renewal: { expertId, ...refusals.needs_renewal },
  needs_test: { expertId, ...refusals.needs_test },
  not_eligible: { expertId, ...refusals.not_eligible },
};
const previewResults = {
  can_assign: { status: 'can_assign', jobTitle: 'Reviewer', expected: ready.expected },
  saved: { status: 'saved', assignment: saved },
  ...refusals,
};
const project = { id: projectId, name: 'Example project' };
const person = { id: expertId, fullName: 'Example expert' };

/** One copy for each object inside `value`, with an extra field added there. */
function withNestedExtras(value: unknown, path = ''): { path: string; value: unknown }[] {
  if (typeof value !== 'object' || value === null) return [];
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return items.flatMap((item, index) =>
      withNestedExtras(item, `${path}[${index}]`).map((changed) => ({
        path: changed.path,
        value: items.map((other, position) => (position === index ? changed.value : other)),
      })),
    );
  }
  return [
    ...(path === '' ? [] : [{ path, value: { ...value, extra: 12 } }]),
    ...Object.entries(value).flatMap(([key, child]) =>
      withNestedExtras(child, `${path}.${key}`).map((changed) => ({
        path: changed.path,
        value: { ...value, [key]: changed.value },
      })),
    ),
  ];
}

const cursor = { assignedAt: clock, id: assignmentId };
const nested = [
  {
    name: 'preview can_assign',
    schema: previewReplySchema,
    value: { project, person, result: previewResults.can_assign },
    paths: ['.project', '.person', '.result', '.result.expected', '.result.expected.terms'],
  },
  {
    name: 'preview saved',
    schema: previewReplySchema,
    value: { project, person, result: previewResults.saved },
    paths: ['.project', '.person', '.result', '.result.assignment', '.result.assignment.terms'],
  },
  {
    name: 'preview refusal',
    schema: previewReplySchema,
    value: { project, person, result: refusals.needs_test },
    paths: ['.project', '.person', '.result'],
  },
  {
    name: 'readyExperts',
    schema: readyExpertsReplySchema,
    value: {
      project: { ...project, status: 'active' },
      items: [{ expertId, fullName: 'Example expert', jobTitle: 'Reviewer' }],
      nextCursor: null,
    },
    paths: ['.project', '.items[0]'],
  },
  {
    name: 'assignments',
    schema: assignmentsReplySchema,
    value: {
      project,
      items: [{ ...saved, expertId, fullName: 'Example expert' }],
      nextCursor: cursor,
    },
    paths: ['.project', '.items[0]', '.items[0].terms', '.nextCursor'],
  },
  {
    name: 'myAssignments',
    schema: myAssignmentsReplySchema,
    value: { items: [{ ...saved, projectName: 'Example project' }], nextCursor: cursor },
    paths: ['.items[0]', '.items[0].terms', '.nextCursor'],
  },
  {
    name: 'assignments input',
    schema: assignmentsInputSchema,
    value: { projectId, cursor },
    paths: ['.cursor'],
  },
  {
    name: 'myAssignments input',
    schema: myAssignmentsInputSchema,
    value: { cursor },
    paths: ['.cursor'],
  },
  {
    name: 'assign input',
    schema: assignInputSchema,
    value: { projectId, expertId, expected: ready.expected },
    paths: ['.expected', '.expected.terms'],
  },
];

describe('nested objects', () => {
  it.each(nested)('covers every object inside $name', ({ schema, value, paths }) => {
    expect(schema.safeParse(value)).toEqual({ success: true, data: value });
    expect(withNestedExtras(value).map(({ path }) => path)).toEqual(paths);
  });

  it.each(
    nested.flatMap(({ name, schema, value }) =>
      withNestedExtras(value).map((changed) => ({ name, schema, ...changed })),
    ),
  )('$name refuses an extra field in $path', ({ schema, value }) => {
    expect(schema.safeParse(value).success).toBe(false);
  });
});

describe('reply schemas', () => {
  const accepts = (schema: { safeParse(value: unknown): { success: boolean } }, value: unknown) =>
    schema.safeParse(value).success;

  const replies = [
    ...Object.entries(refusals).map(([name, value]) => ({
      name: `refusal ${name}`,
      schema: assignmentRefusalSchema,
      value,
    })),
    ...Object.entries(assignReplies).map(([name, value]) => ({
      name: `assign ${name}`,
      schema: assignReplySchema,
      value,
    })),
    ...Object.entries(previewResults).map(([name, value]) => ({
      name: `preview result ${name}`,
      schema: previewResultSchema,
      value,
    })),
    {
      name: 'preview',
      schema: previewReplySchema,
      value: { project, person, result: previewResults.can_assign },
    },
    {
      name: 'readyExperts',
      schema: readyExpertsReplySchema,
      value: {
        project: { ...project, status: 'active' },
        items: [{ expertId, fullName: 'Example expert', jobTitle: 'Reviewer' }],
        nextCursor: expertId,
      },
    },
    {
      name: 'assignments',
      schema: assignmentsReplySchema,
      value: {
        project,
        items: [{ ...saved, expertId, fullName: 'Example expert' }],
        nextCursor: { assignedAt: clock, id: assignmentId },
      },
    },
    {
      name: 'myAssignments',
      schema: myAssignmentsReplySchema,
      value: { items: [{ ...unsaved, projectName: 'Example project' }], nextCursor: null },
    },
  ];

  it.each(replies)('$name needs every field and allows no others', ({ schema, value }) => {
    expect(schema.safeParse(value)).toEqual({ success: true, data: value });
    for (const field of Object.keys(value)) {
      const missing = Object.fromEntries(Object.entries(value).filter(([key]) => key !== field));
      expect(accepts(schema, missing), `without ${field}`).toBe(false);
    }
    for (const extra of ['check', 'kind', 'extra']) {
      expect(accepts(schema, { ...value, [extra]: 12 }), `with ${extra}`).toBe(false);
    }
  });

  it('matches the list of fields that the page test will compare', () => {
    const byStatus = (
      options: readonly { shape: { status: { value: string } } & Record<string, unknown> }[],
    ) => Object.fromEntries(options.map(({ shape }) => [shape.status.value, Object.keys(shape)]));
    const list = <Item>(schema: {
      shape: Record<string, unknown> & { items: { element: { shape: Item & object } } };
    }) => ({
      reply: Object.keys(schema.shape),
      item: Object.keys(schema.shape.items.element.shape),
    });

    expect({
      refusal: byStatus(assignmentRefusalSchema.options),
      assign: byStatus(assignReplySchema.options),
      previewResult: byStatus(previewResultSchema.options),
      preview: {
        reply: Object.keys(previewReplySchema.shape),
        project: Object.keys(previewReplySchema.shape.project.shape),
        person: Object.keys(previewReplySchema.shape.person.unwrap().shape),
      },
      expected: Object.keys(expectationSchema.shape),
      terms: Object.keys(agreedTermsSchema.shape),
      saved: Object.keys(savedAssignmentSchema.shape),
      cursor: Object.keys(assignmentsReplySchema.shape.nextCursor.unwrap().shape),
      readyExperts: {
        ...list(readyExpertsReplySchema),
        project: Object.keys(readyExpertsReplySchema.shape.project.shape),
      },
      assignments: {
        ...list(assignmentsReplySchema),
        project: Object.keys(assignmentsReplySchema.shape.project.shape),
      },
      myAssignments: list(myAssignmentsReplySchema),
    }).toEqual(ASSIGNMENT_FIELDS);
  });

  it('allows exactly the reasons that checks 3-13 give', () => {
    const given = Object.values(results).flatMap(({ result }) =>
      'refusal' in result && 'reason' in result.refusal ? [result.refusal.reason] : [],
    );
    expect([...ASSIGNMENT_REFUSAL_REASONS].sort()).toEqual([...new Set(given)].sort());
    for (const reason of ASSIGNMENT_REFUSAL_REASONS) {
      expect(accepts(assignmentRefusalSchema, { status: 'not_eligible', reason })).toBe(true);
    }
  });

  it.each([
    'already_agreed',
    'invitation_terms_differ',
    'test_unavailable',
    'invitations_unavailable',
    'headcount_changed',
    'needs_consent',
    'wrong_role',
    'not_found',
  ])('never allows the reason %s', (reason) => {
    const refusal = { status: 'not_eligible', reason };
    expect(accepts(assignmentRefusalSchema, refusal)).toBe(false);
    expect(accepts(assignReplySchema, { expertId, ...refusal })).toBe(false);
    expect(accepts(previewResultSchema, refusal)).toBe(false);
  });

  it.each([
    { status: 'invited', invitationId: unknownId },
    { status: 'already_invited', invitationId: unknownId },
    { status: 'can_invite', defaults: null },
    { status: 'selection_changed' },
    { status: 'project_full' },
    { status: 'can_assign_now' },
    { status: 'can_save' },
  ])('never allows the status in %j', (value) => {
    expect(accepts(assignmentRefusalSchema, value)).toBe(false);
    expect(accepts(assignReplySchema, { expertId, ...value })).toBe(false);
    expect(accepts(previewResultSchema, value)).toBe(false);
  });

  it('keeps missing proof and tests complete, ordered and without repeats', () => {
    const renewal = (steps: readonly string[]) =>
      accepts(assignmentRefusalSchema, { status: 'needs_renewal', steps });
    expect([['identity'], ['contract'], ['identity', 'contract']].map(renewal)).toEqual([
      true,
      true,
      true,
    ]);
    expect(
      [[], ['contract', 'identity'], ['identity', 'identity'], ['project_test']].map(renewal),
    ).toEqual([false, false, false, false]);
    const tests = (assessmentIds: readonly string[]) =>
      accepts(assignmentRefusalSchema, { status: 'needs_test', assessmentIds });
    expect(tests([testIds[0]])).toBe(true);
    expect([[], [testIds[0], testIds[0]], ['test']].map(tests)).toEqual([false, false, false]);
  });

  it.each(order.slice(order.indexOf('account_inactive')))(
    'sends %s without its check number, for the action and preview',
    (name) => {
      const found = runWith(results[name].change);
      if (found.kind !== 'refused' || found.check === 2) throw new Error('Expected a refusal');
      expect(assignmentRefusalSchema.parse(found.refusal)).toEqual(found.refusal);
      expect(assignReplySchema.parse({ expertId, ...found.refusal })).toEqual({
        expertId,
        ...found.refusal,
      });
      expect(JSON.stringify(found.refusal)).not.toContain('check');
      expect(accepts(assignmentRefusalSchema, found)).toBe(false);
      expect(accepts(assignmentRefusalSchema, { ...found.refusal, check: found.check })).toBe(
        false,
      );
    },
  );

  it('never shows details about an erased person', () => {
    const reply = (who: typeof person | null, result: object) =>
      accepts(previewReplySchema, { project, person: who, result });
    expect(reply(null, { status: 'saved', assignment: unsaved })).toBe(true);
    expect(reply(null, { status: 'not_eligible', reason: 'account_inactive' })).toBe(true);
    for (const detail of ['jobTitle', 'terms', 'assignedAt'] as const) {
      const assignment = { ...unsaved, [detail]: saved[detail] };
      expect(reply(null, { status: 'saved', assignment }), detail).toBe(false);
    }
    expect(reply(null, previewResults.can_assign)).toBe(false);
    expect(reply(null, refusals.needs_test)).toBe(false);
    expect(reply(null, { status: 'not_eligible', reason: 'project_full' })).toBe(false);
    expect(reply(person, { status: 'saved', assignment: unsaved })).toBe(true);
  });

  it.each([
    {
      name: 'readyExperts',
      schema: readyExpertsReplySchema,
      page: { project: { ...project, status: 'active' } },
      item: { expertId, fullName: 'Example expert', jobTitle: 'Reviewer' },
    },
    {
      name: 'assignments',
      schema: assignmentsReplySchema,
      page: { project },
      item: { ...saved, expertId, fullName: 'Example expert' },
    },
    {
      name: 'myAssignments',
      schema: myAssignmentsReplySchema,
      page: {},
      item: { ...saved, projectName: 'Example project' },
    },
  ])('allows 25 rows on a $name page, not 26', ({ schema, page, item }) => {
    const rows = (count: number) => ({
      ...page,
      items: Array.from({ length: count }, () => item),
      nextCursor: null,
    });
    expect(accepts(schema, rows(25))).toBe(true);
    expect(accepts(schema, rows(26))).toBe(false);
  });
});

describe('input schemas', () => {
  const inputs = [
    { name: 'readyExperts', schema: readyExpertsInputSchema, value: { projectId } },
    { name: 'assignments', schema: assignmentsInputSchema, value: { projectId } },
    { name: 'preview', schema: previewInputSchema, value: { projectId, expertId } },
    {
      name: 'assign',
      schema: assignInputSchema,
      value: { projectId, expertId, expected: ready.expected },
    },
    { name: 'myAssignments', schema: myAssignmentsInputSchema, value: {} },
  ];

  it.each(inputs)('$name is strict, and callers cannot add a user, time or override', (input) => {
    const { schema, value } = input;
    expect(schema.safeParse(value)).toEqual({ success: true, data: value });
    for (const field of Object.keys(value)) {
      const missing = Object.fromEntries(Object.entries(value).filter(([key]) => key !== field));
      expect(schema.safeParse(missing).success, `without ${field}`).toBe(false);
    }
    for (const extra of ['actorId', 'clock', 'override', 'reason', 'check']) {
      expect(schema.safeParse({ ...value, [extra]: null }).success, `with ${extra}`).toBe(false);
    }
  });

  it('makes every ID lower case once checked', () => {
    const upper = {
      projectId: projectId.toUpperCase(),
      expertId: expertId.toUpperCase(),
      expected: {
        applicationId: applicationId.toUpperCase(),
        consentId: consentId.toUpperCase(),
        terms,
      },
    };
    expect(assignInputSchema.parse(upper)).toEqual({
      projectId,
      expertId,
      expected: ready.expected,
    });
    expect(readyExpertsInputSchema.parse({ projectId, cursor: expertId.toUpperCase() })).toEqual({
      projectId,
      cursor: expertId,
    });
    expect(
      myAssignmentsInputSchema.parse({ cursor: { ...cursor, id: assignmentId.toUpperCase() } }),
    ).toEqual({ cursor });
    expect(previewInputSchema.safeParse({ projectId, expertId: 'expert' }).success).toBe(false);
  });

  it('keeps cursor times exact and refuses any other format', () => {
    expect(assignmentsInputSchema.parse({ projectId, cursor })).toEqual({ projectId, cursor });
    const bad = [
      '2026-03-10T12:00:00.000Z',
      '2026-03-10T12:00:00.000500+00:00',
      '2026-02-30T12:00:00.000500Z',
      '0000-01-01T00:00:00.000000Z',
      '10000-01-01T00:00:00.000000Z',
      'infinity',
    ];
    for (const assignedAt of bad) {
      expect(exactTimeSchema.safeParse(assignedAt).success, assignedAt).toBe(false);
      expect(
        assignmentsInputSchema.safeParse({ projectId, cursor: { ...cursor, assignedAt } }).success,
        assignedAt,
      ).toBe(false);
    }
  });

  it.each([
    { rateMinor: -1 },
    { rateMinor: 1.5 },
    { currency: 'XXX' },
    { currency: 'eur' },
    { rateUnit: 'week' },
    { hoursPerWeek: 0 },
    { hoursPerWeek: 169 },
    { startsOn: '2026-02-30' },
    { extra: true },
  ])('refuses expected terms with %j', (change) => {
    const expected = { ...ready.expected, terms: { ...terms, ...change } };
    expect(assignInputSchema.safeParse({ projectId, expertId, expected }).success).toBe(false);
  });

  it('needs all five expected terms, using null for unknown ones', () => {
    const parse = (value: object) =>
      assignInputSchema.safeParse({
        projectId,
        expertId,
        expected: { ...ready.expected, terms: value },
      }).success;
    expect(parse({ ...terms, hoursPerWeek: null, startsOn: null })).toBe(true);
    for (const field of Object.keys(terms)) {
      expect(
        parse(Object.fromEntries(Object.entries(terms).filter(([key]) => key !== field))),
        field,
      ).toBe(false);
    }
  });
});
