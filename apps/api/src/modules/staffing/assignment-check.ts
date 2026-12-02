import type {
  ApplicationStatus,
  ContractStatus,
  IdentityVerificationStatus,
  OfferStatus,
  PoolStatus,
  ProjectConsentStatus,
  ProjectStatus,
  UserRole,
  UserStatus,
} from '@aptura/db/enums';
import type { AgreedTerms, AssignExpectation } from '../../contracts/staffing.js';
import type { ProjectTestState } from '../../core/pipeline/consent.js';
import {
  agreedTermsSchema,
  ASSIGNMENT_FIELDS,
  exactTimeSchema,
  idSchema,
  type AssignmentRefusal,
} from './assignment-schemas.js';

/*
 * Decides whether one expert can be assigned to one project. It only uses the
 * facts it is given: it never reads the database or the clock, and it saves
 * nothing. Times are exact UTC text from the database (see `exactTimeSchema`),
 * because a JavaScript date would lose the microseconds. IDs are lower case.
 *
 * The check numbers are private. Tests use them to tell apart checks that give
 * the same reason. Only send `refusal`, and never log the number.
 */

export interface ScopeFacts {
  opsUser: { role: UserRole; status: UserStatus; erased: boolean } | null;
  projectExists: boolean;
  /** Null when there is no such person. */
  expertRole: UserRole | null;
  /** This expert's active assignment on this project. */
  assignmentId: string | null;
}

export interface AssignmentFacts {
  expert: { id: string; status: UserStatus; erased: boolean; poolStatus: PoolStatus };
  project: {
    id: string;
    status: ProjectStatus;
    headcountTarget: number | null;
    /** Every active assignment, including ones without saved terms. */
    activeAssignments: number;
    /** 1 when the project has no staffing state. */
    consentGeneration: number;
    /** 1 when the project has no staffing state. */
    requirementsRevision: number;
  };
  /** All this expert's applications, for any project. */
  applications: readonly {
    id: string;
    expertId: string;
    jobId: string;
    /** The job's project. */
    projectId: string | null;
    status: ApplicationStatus;
    statusChangedAt: string;
  }[];
  /** Must include every offer on those applications that a consent could name. */
  offers: readonly {
    id: string;
    applicationId: string;
    projectId: string | null;
    status: OfferStatus;
    replaced: boolean;
    terms: AgreedTerms;
  }[];
  /** All this expert's consents. */
  consents: readonly {
    id: string;
    expertId: string;
    projectId: string;
    offerId: string | null;
    invitationId: string | null;
    status: ProjectConsentStatus;
    expiresAt: string;
    consentGeneration: number;
    requirementsRevision: number;
    terms: AgreedTerms;
  }[];
  /** All this expert's identity checks. */
  identityChecks: readonly {
    id: string;
    status: IdentityVerificationStatus;
    completedAt: string | null;
    /**
     * Use `never` only when the saved expiry is null. Infinite times have no
     * text either, so a missing `at` must not look like `never`.
     */
    expiry: { kind: 'never' } | { kind: 'at'; at: string };
  }[];
  /** All this expert's MSAs. */
  msas: readonly {
    status: ContractStatus;
    hasSignedAt: boolean;
    voided: boolean;
    hasPdf: boolean;
  }[];
  /** From `readProjectTestStates`, for every required project and job test. */
  tests: readonly ProjectTestState[];
  /** The hours in the expert's live details. Null when unknown. */
  liveHours: number | null;
  /** One entry for each of their active assignments on any project. Null when unknown. */
  assignedHours: readonly (number | null)[];
}

/** The rows the action locked. */
export interface LockedRows {
  jobId: string;
  applicationId: string;
  offerIds: readonly string[];
  consentIds: readonly string[];
}

export type ScopeResult =
  | { kind: 'error'; check: 1; reason: 'wrong_role' | 'not_found' }
  | {
      kind: 'refused';
      check: 2;
      refusal: { status: 'already_assigned'; assignmentId: string };
    };

type LaterCheck = 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13;

export interface Refused {
  kind: 'refused';
  check: LaterCheck;
  refusal: AssignmentRefusal;
}

/** Only the action can get this. A preview can't. */
export interface CanSave {
  kind: 'can_save';
  selection: AssignExpectation & { offerId: string };
}

export interface CanAssign {
  kind: 'can_assign';
  expected: AssignExpectation;
}

type Application = AssignmentFacts['applications'][number];
type Offer = AssignmentFacts['offers'][number];
type Consent = AssignmentFacts['consents'][number];

function blocked(
  check: LaterCheck,
  reason: Extract<AssignmentRefusal, { status: 'not_eligible' }>['reason'],
): Refused {
  return { kind: 'refused', check, refusal: { status: 'not_eligible', reason } };
}

const isExactTime = (value: unknown) => exactTimeSchema.safeParse(value).success;

/** IDs must already be lower case, because they are compared as text. */
function requireId(id: string): void {
  const parsed = idSchema.safeParse(id);
  if (!parsed.success || parsed.data !== id) {
    // Never include the value.
    throw new RangeError('A required ID is missing or invalid');
  }
}

/**
 * Two missing IDs would look like a match, and a repeated row could hide the
 * other copy. Both are code errors, not refusals.
 */
function requireValidRows(
  { expert, project, applications, offers, consents, identityChecks, tests }: AssignmentFacts,
  action: { expected: AssignExpectation; locked: LockedRows | null } | null,
): void {
  const expected = action === null ? [] : [action.expected];
  const locked = action === null || action.locked === null ? [] : [action.locked];
  const rows = [
    applications.map(({ id }) => id),
    offers.map(({ id }) => id),
    consents.map(({ id }) => id),
    identityChecks.map(({ id }) => id),
    tests.map(({ assessmentId }) => assessmentId),
    ...locked.flatMap(({ offerIds, consentIds }) => [offerIds, consentIds]),
  ];
  const links = [
    expert.id,
    project.id,
    ...applications.flatMap(({ expertId, jobId }) => [expertId, jobId]),
    ...offers.map(({ applicationId }) => applicationId),
    ...consents.flatMap(({ expertId, projectId }) => [expertId, projectId]),
    ...expected.flatMap(({ applicationId, consentId }) => [applicationId, consentId]),
    ...locked.flatMap(({ jobId, applicationId }) => [jobId, applicationId]),
  ];
  const optionalLinks = [
    ...applications.map(({ projectId }) => projectId),
    ...offers.map(({ projectId }) => projectId),
    ...consents.flatMap(({ offerId, invitationId }) => [offerId, invitationId]),
  ].filter((id) => id !== null);

  for (const id of [...rows.flat(), ...links, ...optionalLinks]) requireId(id);
  if (rows.some((ids) => new Set(ids).size !== ids.length)) {
    throw new RangeError('A row appears more than once');
  }
}

/** The newest row, then the highest ID. Null if any time is bad, as the newest is then unknown. */
function findNewest<Row extends { id: string }>(
  rows: readonly Row[],
  timeOf: (row: Row) => string | null,
): Row | null {
  let newest: { row: Row; time: string } | null = null;
  for (const row of rows) {
    const time = timeOf(row);
    if (time === null || !isExactTime(time)) return null;
    if (newest === null || time > newest.time || (time === newest.time && row.id > newest.row.id)) {
      newest = { row, time };
    }
  }
  return newest?.row ?? null;
}

/** An older application for this project comes before a newer one for another project. */
export function chooseApplication({
  expert,
  project,
  applications,
}: AssignmentFacts): Application | null {
  const ready = applications.filter(
    ({ expertId, status }) => expertId === expert.id && status === 'ready',
  );
  const here = ready.filter(({ projectId }) => projectId === project.id);
  return findNewest(here.length > 0 ? here : ready, ({ statusChangedAt }) => statusChangedAt);
}

const sameTerms = (left: AgreedTerms, right: AgreedTerms) =>
  ASSIGNMENT_FIELDS.terms.every((field) => left[field] === right[field]);

const isCurrentVersion = (agreed: number, current: number) =>
  Number.isSafeInteger(agreed) && agreed >= 1 && agreed === current;

/** Consent counts only with the exact accepted offer it came from. */
function findUsableConsent(
  { expert, project, offers, consents }: AssignmentFacts,
  application: Application,
  clock: string,
): { consent: Consent; offer: Offer } | null {
  const today = clock.slice(0, 10);
  const usable = consents.flatMap((consent) => {
    const { startsOn } = consent.terms;
    const offer = offers.find(({ id }) => id === consent.offerId);
    return offer !== undefined &&
      consent.invitationId === null &&
      consent.expertId === expert.id &&
      consent.projectId === project.id &&
      consent.status === 'active' &&
      isExactTime(consent.expiresAt) &&
      consent.expiresAt > clock &&
      agreedTermsSchema.shape.startsOn.safeParse(startsOn).success &&
      (startsOn === null || startsOn >= today) &&
      isCurrentVersion(consent.consentGeneration, project.consentGeneration) &&
      isCurrentVersion(consent.requirementsRevision, project.requirementsRevision) &&
      // This application belongs to this expert. `chooseApplication` checked that.
      offer.applicationId === application.id &&
      offer.projectId === project.id &&
      offer.status === 'accepted' &&
      offer.replaced === false &&
      sameTerms(offer.terms, consent.terms)
      ? [{ consent, offer }]
      : [];
  });
  // The database allows one active consent here, so two means something is wrong.
  const [only, ...others] = usable;
  return only !== undefined && others.length === 0 ? only : null;
}

function hasIdentityProof({ identityChecks }: AssignmentFacts, clock: string): boolean {
  // Only these may be ignored. Any other status, even an unknown one, can replace an approval.
  const decided = identityChecks.filter(
    ({ status }) => status !== 'pending' && status !== 'expired' && status !== 'cancelled',
  );
  const newest = findNewest(decided, ({ completedAt }) => completedAt);
  if (newest?.status !== 'approved') return false;
  const { expiry } = newest;
  return (
    expiry.kind === 'never' || (expiry.kind === 'at' && isExactTime(expiry.at) && expiry.at > clock)
  );
}

const hasMsa = ({ msas }: AssignmentFacts) =>
  msas.some(
    ({ status, hasSignedAt, voided, hasPdf }) =>
      status === 'signed' && hasSignedAt === true && voided === false && hasPdf === true,
  );

const isWeeklyHours = (hours: number, least: 0 | 1) =>
  Number.isInteger(hours) && hours >= least && hours <= 168;

/**
 * Unknown hours are left out of the total. Bad hours never fit, even when the
 * live hours are unknown. Every value is checked before any are added. Check 7
 * has already checked the offer's hours.
 */
function hoursFit(
  { liveHours, assignedHours }: AssignmentFacts,
  offerHours: number | null,
): boolean {
  const assigned = assignedHours.filter((hours) => hours !== null);
  if (!assigned.every((hours) => isWeeklyHours(hours, 1))) return false;
  if (liveHours === null) return true;
  if (!isWeeklyHours(liveHours, 0)) return false;
  return assigned.reduce((total, hours) => total + hours, offerHours ?? 0) <= liveHours;
}

function hasPlace({ headcountTarget, activeAssignments }: AssignmentFacts['project']): boolean {
  if (headcountTarget === null) return true;
  return (
    Number.isSafeInteger(headcountTarget) &&
    Number.isSafeInteger(activeAssignments) &&
    activeAssignments >= 0 &&
    activeAssignments < headcountTarget
  );
}

const holdsRows = (
  locked: LockedRows | null,
  application: Application,
  offer: Offer,
  consent: Consent,
) =>
  locked !== null &&
  locked.jobId === application.jobId &&
  locked.applicationId === application.id &&
  locked.offerIds.includes(offer.id) &&
  locked.consentIds.includes(consent.id);

/** Checks 3-13, in order. Without `action`, this is a preview and skips 5, 11 and 12. */
function decide(
  facts: AssignmentFacts,
  clock: string,
  action: { expected: AssignExpectation; locked: LockedRows | null } | null,
): Refused | CanSave {
  // Without an exact time, no expiry can be checked. This is a code error, not a refusal.
  if (!isExactTime(clock)) throw new RangeError('The decision time must be exact UTC text');
  requireValidRows(facts, action);
  const { expert, project, tests } = facts;

  if (expert.status !== 'active' || expert.erased !== false) return blocked(3, 'account_inactive');
  if (expert.poolStatus === 'paused') return blocked(3, 'pool_paused');
  if (expert.poolStatus !== 'active') return blocked(3, 'pool_blocked');
  if (project.status !== 'active') return blocked(3, 'project_not_active');

  const application = chooseApplication(facts);
  if (application === null) return blocked(4, 'no_ready_application');

  if (action !== null && application.id !== action.expected.applicationId) {
    return blocked(5, 'selection_changed');
  }

  const agreed =
    application.projectId === project.id ? findUsableConsent(facts, application, clock) : null;
  if (agreed === null) {
    return { kind: 'refused', check: 6, refusal: { status: 'needs_consent' } };
  }
  const { consent, offer } = agreed;

  const { data: terms } = agreedTermsSchema.safeParse(consent.terms);
  if (terms === undefined) return blocked(7, 'terms_unavailable');

  const steps: ('identity' | 'contract')[] = [];
  if (!hasIdentityProof(facts, clock)) steps.push('identity');
  if (!hasMsa(facts)) steps.push('contract');
  if (steps.length > 0) {
    return { kind: 'refused', check: 8, refusal: { status: 'needs_renewal', steps } };
  }

  if (tests.some(({ state }) => state === 'updating')) return blocked(9, 'result_updating');
  const assessmentIds = tests
    .filter(({ state }) => state !== 'passed')
    .map(({ assessmentId }) => assessmentId);
  if (assessmentIds.length > 0) {
    return { kind: 'refused', check: 9, refusal: { status: 'needs_test', assessmentIds } };
  }

  if (!hoursFit(facts, terms.hoursPerWeek)) return blocked(10, 'hours_unavailable');

  if (action !== null) {
    if (!sameTerms(action.expected.terms, terms)) return blocked(11, 'terms_changed');
    if (action.expected.consentId !== consent.id) return blocked(11, 'selection_changed');
    if (!holdsRows(action.locked, application, offer, consent)) {
      return blocked(12, 'selection_changed');
    }
  }

  if (!hasPlace(project)) return blocked(13, 'project_full');

  return {
    kind: 'can_save',
    selection: {
      applicationId: application.id,
      offerId: offer.id,
      consentId: consent.id,
      terms,
    },
  };
}

/**
 * Checks 1-2. Run these once the project is locked, and stop if there is a
 * result. `error` is an API error, not a refusal.
 */
export function checkScope(facts: ScopeFacts): ScopeResult | null {
  const { opsUser, projectExists, expertRole, assignmentId } = facts;
  if (opsUser?.role !== 'ops' || opsUser.status !== 'active' || opsUser.erased !== false) {
    return { kind: 'error', check: 1, reason: 'wrong_role' };
  }
  if (projectExists !== true || expertRole !== 'expert') {
    return { kind: 'error', check: 1, reason: 'not_found' };
  }
  if (assignmentId !== null) {
    requireId(assignmentId);
    return { kind: 'refused', check: 2, refusal: { status: 'already_assigned', assignmentId } };
  }
  return null;
}

/**
 * Checks 3-13 for the action. Read every fact again after the locks, then pass
 * the one time from `readDecisionClock`. Pass null for `locked` if a link
 * didn't match, so nothing can be saved.
 */
export function checkAssignment(
  facts: AssignmentFacts,
  clock: string,
  expected: AssignExpectation,
  locked: LockedRows | null,
): Refused | CanSave {
  return decide(facts, clock, { expected, locked });
}

/** The same checks for a preview, except 5, 11 and 12. It can't allow a save. */
export function checkPreview(facts: AssignmentFacts, clock: string): Refused | CanAssign {
  const result = decide(facts, clock, null);
  if (result.kind === 'refused') return result;
  const { applicationId, consentId, terms } = result.selection;
  return { kind: 'can_assign', expected: { applicationId, consentId, terms } };
}
