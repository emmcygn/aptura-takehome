import { createHash } from 'node:crypto';
import {
  agreementAddenda,
  applications,
  assessments,
  expertProfiles,
  lockExpertsForPersonalData,
  newId,
  offers,
  projectConsents,
  projectInvitations,
  projects,
  users,
  type ApplicationStatus,
  type Db,
  type ProjectConsent,
  type ProjectConsentStatus,
  type Tx,
} from '@aptura/db';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type {
  Agreement,
  AgreementActor,
  AgreementInput,
  ProjectAgreements,
  ShownAgreement,
} from '../../contracts/agreements.js';
import type { ApplicationLifecycle } from '../../contracts/application-lifecycle.js';
import type { ConsentSource } from '../../contracts/attempts.js';
import type { AgreedTerms } from '../../contracts/staffing.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import {
  readDecisionClock,
  readProjectCounters,
  readRequiredProjectTests,
  readUsableConsent,
} from '../../core/pipeline/consent.js';
import { requirePrivateReadAccess } from '../../core/pipeline/private-reads.js';
import { agreedTermsText, payTermsText, pickTerms } from '../../core/pipeline/terms.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';

const CONSENT_MS = 30 * 86_400_000;

const notFound = () =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'This agreement is unavailable.',
  });

const stale = (message: string) =>
  new AppError({ code: 'CONFLICT', reason: 'stale_state', message });

const cannotAgreeAgain = () =>
  stale('You can no longer agree to these terms. Reload the page to see what to do next.');

/** Compared in SQL, because a JavaScript date would drop the microseconds. */
const isDueSql = (clock: string) =>
  sql<boolean>`(${projectConsents.status} = 'active'
    AND ${projectConsents.expiresAt} <= ${clock}::timestamptz)`;

/**
 * Whether the expert's consent is still saved as active, but has expired. Lock
 * it first, then read the clock.
 */
async function isDue(tx: Tx, consent: ProjectConsent, clock: string): Promise<boolean> {
  const [saved] = await tx
    .select({ due: isDueSql(clock) })
    .from(projectConsents)
    .where(eq(projectConsents.id, consent.id));
  return saved?.due === true;
}

/** Keeps a name on one line, so it cannot look like another term. */
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();

/** Hashes the same string that is shown and saved. */
function withHash(agreement: Omit<Agreement, 'agreementHash'>): Agreement {
  const agreementHash = createHash('sha256').update(agreement.text).digest('hex');
  return { ...agreement, agreementHash };
}

async function readAgreement(tx: Db | Tx, input: AgreementInput): Promise<Agreement> {
  const { projectId, applicationId, terms } = input;
  if (projectId === null) {
    return withHash({ text: agreedTermsText(terms), requirementsRevision: null, tests: [] });
  }
  const [project] = await tx
    .select({ name: projects.name })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (project === undefined) throw new Error('The project does not exist');
  const { requirementsRevision } = await readProjectCounters(tx, projectId);
  const ids = await readRequiredProjectTests(tx, { projectId, applicationId });
  const titles = new Map(
    ids.length === 0
      ? []
      : (
          await tx
            .select({ id: assessments.id, title: assessments.title })
            .from(assessments)
            .where(inArray(assessments.id, [...ids]))
        ).map(({ id, title }) => [id, title]),
  );
  const tests = ids.map((id) => {
    const title = titles.get(id);
    if (title === undefined) throw new Error('A required test does not exist');
    return { id, title: oneLine(title) };
  });
  const testText =
    tests.length === 0
      ? 'Required tests: None'
      : ['Required tests:', ...tests.map(({ title }) => `- ${title}`)].join('\n');
  return withHash({
    text: [`Project: ${oneLine(project.name)}`, agreedTermsText(terms), testText].join('\n'),
    requirementsRevision,
    tests,
  });
}

/** Why these terms cannot be agreed to now, whatever the expert was shown. */
async function findTermsRefusal(
  tx: Db | Tx,
  input: AgreementInput,
  clock: string,
): Promise<AppError | null> {
  if (input.projectId !== null) {
    const [project] = await tx
      .select({ status: projects.status })
      .from(projects)
      .where(eq(projects.id, input.projectId));
    if (project?.status !== 'active') {
      return new AppError({
        code: 'PRECONDITION_FAILED',
        reason: 'project_not_active',
        message: 'This project is not open right now.',
      });
    }
  }
  // The clock is in UTC, so its first 10 characters are today's date.
  if (input.terms.startsOn !== null && input.terms.startsOn < clock.slice(0, 10)) {
    return stale('The start date has passed. The team needs to send you new terms.');
  }
  return null;
}

/** Why the expert cannot agree to this text, based on what they were shown. */
function findShownRefusal(agreement: Agreement, shown: ShownAgreement): AppError | null {
  if (agreement.requirementsRevision !== shown.requirementsRevision) {
    return new AppError({
      code: 'CONFLICT',
      reason: 'requirement_changed',
      message: 'The tests for this project have changed. Review them and try again.',
    });
  }
  // The revision only covers which tests are needed, not names or wording.
  return agreement.agreementHash === shown.agreementHash
    ? null
    : stale('This agreement has changed. Reload the page and review it again.');
}

const isFrom = (consent: Pick<ProjectConsent, 'offerId' | 'invitationId'>, source: ConsentSource) =>
  (source.kind === 'offer' ? consent.offerId : consent.invitationId) === source.id;

/**
 * Consent to another offer or invitation is never silently replaced.
 * `unexpired` is the project's active consent, if it is not due.
 */
function findOtherConsentRefusal(
  unexpired: ProjectConsent | undefined,
  source: ConsentSource,
): AppError | null {
  return unexpired !== undefined && !isFrom(unexpired, source)
    ? stale("You've already agreed to terms for this project. Withdraw that agreement first.")
    : null;
}

function lockConsents(tx: Tx, expertId: string) {
  return tx
    .select()
    .from(projectConsents)
    .where(eq(projectConsents.expertId, expertId))
    .orderBy(asc(projectConsents.id))
    .for('no key update');
}

async function lockProjectConsents(tx: Tx, expertId: string, projectId: string) {
  return (await lockConsents(tx, expertId)).filter((consent) => consent.projectId === projectId);
}

type ConsentEnd =
  | { status: 'expired' }
  | { status: 'withdrawn' }
  | {
      status: 'cancelled';
      cause: 'application_closed' | 'terms_changed' | 'expert_erased';
      actor: AgreementActor;
    };

async function endConsent(
  tx: Tx,
  consent: Pick<ProjectConsent, 'id' | 'expertId' | 'projectId'>,
  end: ConsentEnd,
  recordEvents = true,
): Promise<void> {
  const [ended] = await tx
    .update(projectConsents)
    .set({ status: end.status, endedAt: sql`clock_timestamp()` })
    .where(and(eq(projectConsents.id, consent.id), eq(projectConsents.status, 'active')))
    .returning({ id: projectConsents.id });
  if (ended === undefined) throw stale('This agreement has changed. Reload the page.');
  if (!recordEvents) return;
  const { expertId, projectId } = consent;
  const event = {
    subjectType: 'project_consent' as const,
    subjectId: consent.id,
    expertId,
  };
  switch (end.status) {
    case 'expired':
      await recordModuleEvent(tx, events, {
        ...event,
        actor: null,
        type: 'project_consent.expired',
        payload: { projectId },
      });
      return;
    case 'withdrawn':
      await recordModuleEvent(tx, events, {
        ...event,
        actor: { id: expertId, role: 'expert' },
        type: 'project_consent.withdrawn',
        payload: { projectId },
      });
      return;
    case 'cancelled':
      await recordModuleEvent(tx, events, {
        ...event,
        actor: end.actor,
        type: 'project_consent.cancelled',
        payload: { projectId, cause: end.cause },
      });
  }
}

/**
 * Reads the agreement and checks that the expert can agree to it, based on what
 * they were shown. Save this same agreement. Reading it again could give
 * different text, because test titles are not locked.
 */
async function checkAgreement(
  tx: Tx,
  input: AgreementInput & ShownAgreement,
  clock: string,
): Promise<Outcome<Agreement>> {
  const agreement = await readAgreement(tx, input);
  const refusal = (await findTermsRefusal(tx, input, clock)) ?? findShownRefusal(agreement, input);
  return refusal === null ? { value: agreement } : { refusal };
}

/** Saves a checked agreement, and ends `active`, the project's active consent, if there is one. */
async function saveAgreement(
  tx: Tx,
  input: AgreementInput & { acceptedAt: Date },
  agreement: Agreement,
  previous: { active: ProjectConsent | undefined; renewed: boolean },
): Promise<string | null> {
  const { expertId, source, projectId, acceptedAt } = input;
  const terms = pickTerms(input.terms);
  const sourceIds = {
    offerId: source.kind === 'offer' ? source.id : null,
    invitationId: source.kind === 'invitation' ? source.id : null,
  };
  if (projectId === null) {
    await tx
      .insert(agreementAddenda)
      .values({ ...sourceIds, expertId, termsText: agreement.text, acceptedAt });
    return null;
  }
  if (previous.active !== undefined) {
    await endConsent(tx, previous.active, { status: 'expired' });
  }

  const { consentGeneration, requirementsRevision } = await readProjectCounters(tx, projectId);
  const consentId = newId();
  await tx.insert(projectConsents).values({
    ...terms,
    ...sourceIds,
    id: consentId,
    expertId,
    projectId,
    consentGeneration,
    requirementsRevision,
    acceptedAt,
    expiresAt: new Date(acceptedAt.getTime() + CONSENT_MS),
  });
  await tx.insert(agreementAddenda).values({
    ...sourceIds,
    expertId,
    consentId,
    projectId,
    consentGeneration,
    requirementsRevision,
    testAssessmentIds: agreement.tests.map(({ id }) => id),
    termsText: agreement.text,
    acceptedAt,
  });
  await recordModuleEvent(tx, events, {
    actor: { id: expertId, role: 'expert' },
    type: 'project_consent.given',
    subjectType: 'project_consent',
    subjectId: consentId,
    expertId,
    payload: {
      projectId,
      source: source.kind,
      sourceId: source.id,
      renewed: previous.renewed,
    },
  });
  return consentId;
}

const give: ProjectAgreements['give'] = async (tx, input) => {
  const { expertId, source, projectId } = input;
  const consents = projectId === null ? [] : await lockProjectConsents(tx, expertId, projectId);
  const clock = input.clock ?? (await readDecisionClock(tx));
  const checked = await checkAgreement(tx, input, clock);
  if ('refusal' in checked) throw checked.refusal;
  const active = consents.find(({ status }) => status === 'active');
  const due = active !== undefined && (await isDue(tx, active, clock));
  const otherRefusal = findOtherConsentRefusal(due ? undefined : active, source);
  if (otherRefusal !== null) throw otherRefusal;
  return saveAgreement(tx, input, checked.value, {
    active,
    renewed: consents.some((consent) => isFrom(consent, source)),
  });
};

async function lockActiveForSource(tx: Tx, expertId: string, source: ConsentSource) {
  const [active] = await tx
    .select()
    .from(projectConsents)
    .where(
      and(
        eq(projectConsents.expertId, expertId),
        eq(
          source.kind === 'offer' ? projectConsents.offerId : projectConsents.invitationId,
          source.id,
        ),
        eq(projectConsents.status, 'active'),
      ),
    )
    .for('no key update');
  return active;
}

export const projectAgreements: ProjectAgreements = {
  read: readAgreement,
  give,

  async saveEarlierText(tx, { expertId, offerId, terms }) {
    const [own] = await tx
      .select({ id: offers.id })
      .from(offers)
      .innerJoin(applications, eq(applications.id, offers.applicationId))
      .where(and(eq(offers.id, offerId), eq(applications.expertId, expertId)));
    if (own === undefined) throw new Error("The offer is not this expert's");
    const [saved] = await tx
      .select({ id: agreementAddenda.id })
      .from(agreementAddenda)
      .where(and(eq(agreementAddenda.offerId, offerId), eq(agreementAddenda.expertId, expertId)))
      .limit(1);
    if (saved !== undefined) return true;
    // Consent should have been saved with its full text, so that text is
    // missing. The database refuses text from the terms alone after consent.
    const [consent] = await tx
      .select({ id: projectConsents.id })
      .from(projectConsents)
      .where(eq(projectConsents.offerId, offerId))
      .limit(1);
    if (consent !== undefined) return false;
    await tx.insert(agreementAddenda).values({
      expertId,
      offerId,
      termsText: agreedTermsText(terms),
      acceptedAt: sql`(SELECT responded_at FROM public.offers WHERE id = ${offerId})`,
    });
    return true;
  },

  async lockActiveConsent(tx, { expertId, source, clock }) {
    const active = await lockActiveForSource(tx, expertId, source);
    if (active === undefined) return null;
    if (!(await isDue(tx, active, clock ?? (await readDecisionClock(tx))))) return active.id;
    await endConsent(tx, active, { status: 'expired' });
    return null;
  },

  async cancelConsentForSource(tx, { expertId, source, cause, actor, recordEvents, clock }) {
    const active = await lockActiveForSource(tx, expertId, source);
    if (active === undefined) return;
    const due = await isDue(tx, active, clock ?? (await readDecisionClock(tx)));
    const end = due
      ? { status: 'expired' as const }
      : { status: 'cancelled' as const, cause, actor };
    await endConsent(tx, active, end, recordEvents);
  },
};

const AGREED_STATUSES: readonly ApplicationStatus[] = ['onboarding', 'ready'];

const sameTerms = (a: AgreedTerms, b: AgreedTerms) =>
  a.rateMinor === b.rateMinor &&
  a.currency === b.currency &&
  a.rateUnit === b.rateUnit &&
  a.hoursPerWeek === b.hoursPerWeek &&
  a.startsOn === b.startsOn;

function sourceOf({ offerId, invitationId }: ProjectConsent): ConsentSource {
  if (offerId !== null) return { kind: 'offer', id: offerId };
  if (invitationId !== null) return { kind: 'invitation', id: invitationId };
  throw new Error('This consent has no source');
}

/**
 * What agreeing again would agree to, taken from the source. Null unless the
 * source still applies to this expert and project, with the same terms.
 */
async function readRenewal(tx: Db | Tx, consent: ProjectConsent): Promise<AgreementInput | null> {
  const { expertId, projectId } = consent;
  const source = sourceOf(consent);
  const input = { expertId, projectId, source };
  if (source.kind === 'invitation') {
    const [invitation] = await tx
      .select()
      .from(projectInvitations)
      .where(
        and(
          eq(projectInvitations.id, source.id),
          eq(projectInvitations.expertId, expertId),
          eq(projectInvitations.projectId, projectId),
          eq(projectInvitations.status, 'accepted'),
        ),
      );
    return invitation !== undefined && sameTerms(invitation, consent)
      ? { ...input, applicationId: null, terms: pickTerms(invitation) }
      : null;
  }
  const [row] = await tx
    .select({ offer: offers })
    .from(offers)
    .innerJoin(applications, eq(applications.id, offers.applicationId))
    .where(
      and(
        eq(offers.id, source.id),
        eq(offers.projectId, projectId),
        eq(offers.status, 'accepted'),
        eq(applications.expertId, expertId),
        inArray(applications.status, [...AGREED_STATUSES]),
      ),
    );
  return row !== undefined && sameTerms(row.offer, consent)
    ? { ...input, applicationId: row.offer.applicationId, terms: pickTerms(row.offer) }
    : null;
}

/** The newest agreement to a source is the only one that can be renewed. */
function canRenew(consent: ProjectConsent, all: readonly ProjectConsent[]): boolean {
  const source = sourceOf(consent);
  const sameSource = all.filter((other) => isFrom(other, source));
  const newer = sameSource.some(
    (other) =>
      other.acceptedAt > consent.acceptedAt ||
      (other.acceptedAt.getTime() === consent.acceptedAt.getTime() && other.id > consent.id),
  );
  return !newer && !sameSource.some(({ status }) => status === 'used' || status === 'cancelled');
}

async function requireActiveExpert(tx: Tx, expertId: string, agreeing: boolean): Promise<void> {
  const [account] = await tx
    .select({ status: users.status, poolStatus: expertProfiles.poolStatus })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(eq(users.id, expertId));
  if (account?.status !== 'active' || (agreeing && account.poolStatus === 'blocked')) {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'account_blocked',
      message:
        'Your account cannot be changed right now. experts@aptura.example is a demo placeholder and is not monitored.',
    });
  }
}

/**
 * Consent and its events refer to the profile. `applicationLifecycle.lock`
 * already locks it, before applications, unless there are none to lock. Then
 * this must be called before locking offers or consents.
 */
function lockProfile(tx: Tx, expertId: string) {
  return tx
    .select({ id: expertProfiles.userId })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId))
    .for('key share');
}

async function findOwnConsent(tx: Tx, expertId: string, consentId: string) {
  const [consent] = await tx
    .select()
    .from(projectConsents)
    .where(and(eq(projectConsents.id, consentId), eq(projectConsents.expertId, expertId)));
  if (consent === undefined) throw notFound();
  return consent;
}

/** A refusal returned from the transaction, so the expiry saved before it commits. */
type Outcome<T> = { refusal: AppError } | { value: T };

function settle<T>(outcome: Outcome<T>): T {
  if ('refusal' in outcome) throw outcome.refusal;
  return outcome.value;
}

export async function withdrawConsent(
  db: Db,
  { expertId, consentId }: { expertId: string; consentId: string },
): Promise<{ status: 'withdrawn' }> {
  const outcome = await retryableTransaction<Outcome<{ status: 'withdrawn' }>>(db, async (tx) => {
    const found = await findOwnConsent(tx, expertId, consentId);
    await lockExpertsForPersonalData(tx, [expertId]);
    await requireActiveExpert(tx, expertId, false);
    await lockProfile(tx, expertId);
    const consents = await lockConsents(tx, expertId);
    const consent = consents.find(({ id }) => id === found.id);
    if (consent === undefined) throw notFound();
    if (consent.status === 'withdrawn') return { value: { status: 'withdrawn' } };
    if (consent.status !== 'active') {
      throw stale('This agreement has already ended. Reload the page.');
    }
    if (await isDue(tx, consent, await readDecisionClock(tx))) {
      await endConsent(tx, consent, { status: 'expired' });
      return { refusal: stale('This agreement has already expired.') };
    }
    await endConsent(tx, consent, { status: 'withdrawn' });
    return { value: { status: 'withdrawn' } };
  });
  return settle(outcome);
}

/**
 * Agrees to the same terms again, if the expert was shown the current text.
 * Returns a consent that is already usable as it is.
 */
export async function reconfirmConsent(
  db: Db,
  lifecycle: ApplicationLifecycle,
  input: {
    expertId: string;
    consentId: string;
    requirementsRevision: number;
    agreementHash: string;
  },
): Promise<{ consentId: string }> {
  const { expertId, requirementsRevision, agreementHash } = input;
  const outcome = await retryableTransaction<Outcome<{ consentId: string }>>(db, async (tx) => {
    const { projectId, offerId, invitationId } = await findOwnConsent(
      tx,
      expertId,
      input.consentId,
    );
    await lockExpertsForPersonalData(tx, [expertId]);
    await requireActiveExpert(tx, expertId, true);
    const [sourceOffer] =
      offerId === null
        ? []
        : await tx
            .select({ applicationId: offers.applicationId })
            .from(offers)
            .where(eq(offers.id, offerId));
    const onboarding = (await lifecycle.listOnboarding(tx, expertId))
      .filter((application) => application.projectId === projectId)
      .map(({ id }) => id);
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('share');
    await lifecycle.lock(tx, expertId, [
      ...new Set([
        ...onboarding,
        ...(sourceOffer === undefined ? [] : [sourceOffer.applicationId]),
      ]),
    ]);
    await lockProfile(tx, expertId);
    if (offerId !== null) {
      await tx.select({ id: offers.id }).from(offers).where(eq(offers.id, offerId)).for('share');
    }
    if (invitationId !== null) {
      await tx
        .select({ id: projectInvitations.id })
        .from(projectInvitations)
        .where(eq(projectInvitations.id, invitationId))
        .for('share');
    }
    const consents = await lockProjectConsents(tx, expertId, projectId);
    const consent = consents.find(({ id }) => id === input.consentId);
    if (consent === undefined) throw notFound();
    const clock = await readDecisionClock(tx);
    const source = sourceOf(consent);

    const active = consents.find(({ status }) => status === 'active');
    const due = active !== undefined && (await isDue(tx, active, clock));
    if (due) await endConsent(tx, active, { status: 'expired' });
    const stillActive = due ? undefined : active;

    // From here, refusals are returned, because the expiry above must be saved.
    const renewal = await readRenewal(tx, consent);
    if (renewal === null) return { refusal: cannotAgreeAgain() };
    const shown = { requirementsRevision, agreementHash };
    const checked = await checkAgreement(tx, { ...renewal, ...shown }, clock);
    if ('refusal' in checked) return checked;
    const otherRefusal = findOtherConsentRefusal(stillActive, source);
    if (otherRefusal !== null) return { refusal: otherRefusal };
    const usable = await readUsableConsent(tx, { expertId, projectId, clock });
    if (usable !== null && isFrom(usable, source)) return { value: { consentId: usable.id } };
    if (!canRenew(consent, consents)) return { refusal: cannotAgreeAgain() };

    const consentId = await saveAgreement(
      tx,
      { ...renewal, acceptedAt: new Date(clock) },
      checked.value,
      { active: stillActive, renewed: true },
    );
    if (consentId === null) throw new Error('A project agreement must save consent');
    for (const applicationId of onboarding) {
      await lifecycle.advance(tx, { expertId, applicationId, clock });
    }
    return { value: { consentId } };
  });
  return settle(outcome);
}

export interface MyConsent {
  id: string;
  projectId: string;
  projectName: string;
  source: ConsentSource;
  /** Shows `expired` as soon as it is due, even before that is saved. */
  status: ProjectConsentStatus;
  /** Whether it can be used now. An active one may need agreeing to again. */
  usable: boolean;
  terms: AgreedTerms;
  payText: string;
  acceptedAt: Date;
  expiresAt: Date;
  endedAt: Date | null;
  /** The text saved when they agreed. */
  agreedText: string | null;
  /** What they can agree to again now, or null if they cannot. */
  agreeAgain: Agreement | null;
}

/** The signed-in expert's own consents, newest first. Named fields only. */
export function readMyConsents(db: Db, expertId: string): Promise<MyConsent[]> {
  // One snapshot, so the test list always matches its revision.
  return db.transaction(
    async (tx) => {
      // First, so it starts the snapshot and comes before any private data.
      await requirePrivateReadAccess(tx, expertId);
      const clock = await readDecisionClock(tx);
      const rows = await tx
        .select({
          consent: projectConsents,
          due: isDueSql(clock),
          projectName: projects.name,
          agreedText: agreementAddenda.termsText,
        })
        .from(projectConsents)
        .innerJoin(projects, eq(projects.id, projectConsents.projectId))
        .innerJoin(users, and(eq(users.id, projectConsents.expertId), isNull(users.anonymizedAt)))
        .leftJoin(agreementAddenda, eq(agreementAddenda.consentId, projectConsents.id))
        .where(eq(projectConsents.expertId, expertId))
        .orderBy(desc(projectConsents.acceptedAt), desc(projectConsents.id));
      const all = rows.map(({ consent }) => consent);
      const result: MyConsent[] = [];
      for (const { consent, due, projectName, agreedText } of rows) {
        const { projectId } = consent;
        const source = sourceOf(consent);
        const usable =
          (await readUsableConsent(tx, { expertId, projectId, clock }))?.id === consent.id;
        const renewal = !usable && canRenew(consent, all) ? await readRenewal(tx, consent) : null;
        const unexpired = rows.find(
          (other) =>
            other.consent.projectId === projectId &&
            other.consent.status === 'active' &&
            !other.due,
        )?.consent;
        const canAgree =
          renewal !== null &&
          findOtherConsentRefusal(unexpired, source) === null &&
          (await findTermsRefusal(tx, renewal, clock)) === null;
        const terms = pickTerms(consent);
        result.push({
          id: consent.id,
          projectId,
          projectName,
          source,
          status: due ? 'expired' : consent.status,
          usable,
          terms,
          payText: payTermsText(terms),
          acceptedAt: consent.acceptedAt,
          expiresAt: consent.expiresAt,
          endedAt: consent.endedAt,
          agreedText,
          agreeAgain: canAgree ? await readAgreement(tx, renewal) : null,
        });
      }
      return result;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
