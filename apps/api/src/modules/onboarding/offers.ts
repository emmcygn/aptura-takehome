import { createHash } from 'node:crypto';
import {
  agreementAddenda,
  applications,
  expertProfiles,
  jobs,
  lockExpertsForPersonalData,
  newId,
  offers,
  offerSupersessions,
  projectAssignments,
  projectConsents,
  projects,
  users,
  type ApplicationStatus,
  type Db,
  type Offer,
  type OfferStatus,
  type Tx,
} from '@aptura/db';
import { payDefaultFromListing, type JobPay, type PayDefault } from '@aptura/domain';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, not, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  Agreement,
  AgreementActor,
  OfferActions,
  ProjectAgreements,
  TermsChanged,
} from '../../contracts/agreements.js';
import type { ApplicationLifecycle } from '../../contracts/application-lifecycle.js';
import type { OfferTermsForContract } from '../../contracts/provider-work.js';
import type { AgreedTerms } from '../../contracts/staffing.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { readDecisionClock } from '../../core/pipeline/consent.js';
import { jobPay } from '../../core/pipeline/listing.js';
import { requirePrivateReadAccess } from '../../core/pipeline/private-reads.js';
import { payTermsText, pickTerms } from '../../core/pipeline/terms.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';
import type { OfferTermsInput, respondToOfferSchema } from './offer-schemas.js';

const DAY_MS = 86_400_000;

export interface OfferServices {
  lifecycle: ApplicationLifecycle;
  agreements: ProjectAgreements;
  termsChanged: TermsChanged;
}

const notFound = (what: 'offer' | 'application') =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: `This ${what} is unavailable.`,
  });

const stale = (message = 'This has changed. Reload the page and try again.') =>
  new AppError({ code: 'CONFLICT', reason: 'stale_state', message });

const blocked = (reason: string, message: string) =>
  new AppError({ code: 'PRECONDITION_FAILED', reason, message });

const offerExpired = () => blocked('offer_expired', 'This offer has expired.');
const offerLive = () =>
  blocked('offer_live', 'This application already has an offer. Only one can be sent.');

/** A refusal returned from the transaction, so the expiry saved before it commits. */
type Outcome<T> = { refusal: AppError } | { value: T };

function settle<T>(outcome: Outcome<T>): T {
  if ('refusal' in outcome) throw outcome.refusal;
  return outcome.value;
}

/** Compared in SQL, because a JavaScript date would drop the microseconds. */
const isDueSql = (clock: string) =>
  sql<boolean>`(${offers.status} = 'sent'
    AND coalesce(${offers.expiresAt} <= ${clock}::timestamptz, false))`;

/**
 * Takes the last locks, on the expert's consents. Only then reads the time,
 * once for every expiry check, because a request can wait a long time for a
 * lock. Also finds the application's offers that are due. The offers are
 * already locked. Only the staffing module writes consents.
 */
async function readDeadlines(tx: Tx, expertId: string, applicationId: string) {
  await tx
    .select({ id: projectConsents.id })
    .from(projectConsents)
    .where(eq(projectConsents.expertId, expertId))
    .orderBy(asc(projectConsents.id))
    .for('no key update');
  const clock = await readDecisionClock(tx);
  const rows = await tx
    .select({ id: offers.id })
    .from(offers)
    .where(and(eq(offers.applicationId, applicationId), isDueSql(clock)));
  return { clock, due: new Set(rows.map(({ id }) => id)) };
}

async function requireActiveOps(tx: Tx, opsId: string): Promise<void> {
  const [actor] = await tx
    .select({ role: users.role, status: users.status })
    .from(users)
    .where(eq(users.id, opsId));
  if (actor?.role !== 'ops' || actor.status !== 'active') {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'wrong_role',
      message: 'You do not have access to this.',
    });
  }
}

async function isExpertAvailable(tx: Tx, expertId: string, allowBlocked = false) {
  const [account] = await tx
    .select({ status: users.status, poolStatus: expertProfiles.poolStatus })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(eq(users.id, expertId));
  return account?.status === 'active' && (allowBlocked || account.poolStatus !== 'blocked');
}

const accountBlocked = (message: string) =>
  new AppError({ code: 'FORBIDDEN', reason: 'account_blocked', message });

async function findApplication(tx: Tx, applicationId: string) {
  const [found] = await tx
    .select({
      id: applications.id,
      expertId: applications.expertId,
      status: applications.status,
      jobId: applications.jobId,
      projectId: jobs.projectId,
    })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(eq(applications.id, applicationId));
  return found;
}

/**
 * Locks everything an offer change can touch, then reads it again. Includes
 * every onboarding application and its project, because changed terms can
 * reopen the contract step in all of them.
 */
async function lockOfferScope(
  tx: Tx,
  lifecycle: ApplicationLifecycle,
  input: { applicationId: string; opsId: string | null },
) {
  const found = await findApplication(tx, input.applicationId);
  if (found === undefined) throw notFound('application');
  const { expertId } = found;
  // Accepting opens the onboarding phase. Reconcile waits for this lock, so it
  // cannot skip the application while an old result is read here.
  await lockExpertsForPersonalData(tx, [expertId], [], input.opsId === null ? [] : [input.opsId]);
  if (input.opsId !== null) await requireActiveOps(tx, input.opsId);

  const onboarding = await lifecycle.listOnboarding(tx, expertId);
  const projectIds = [
    ...new Set(
      [found.projectId, ...onboarding.map(({ projectId }) => projectId)].filter(
        (id): id is string => id !== null,
      ),
    ),
  ];
  if (projectIds.length > 0) {
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(inArray(projects.id, projectIds))
      .orderBy(asc(projects.id))
      .for('share');
  }
  // Keeps the job's project the same until commit.
  await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, found.jobId)).for('share');
  // There is always an application here, so this also locks the expert profile
  // `FOR KEY SHARE`, after job steps and before applications.
  await lifecycle.lock(tx, expertId, [...new Set([found.id, ...onboarding.map(({ id }) => id)])]);
  const application = await findApplication(tx, found.id);
  if (
    application === undefined ||
    application.expertId !== expertId ||
    application.projectId !== found.projectId
  ) {
    throw stale();
  }
  const rows = await tx
    .select()
    .from(offers)
    .where(eq(offers.applicationId, application.id))
    .orderBy(asc(offers.id))
    .for('no key update');
  const links =
    rows.length === 0
      ? []
      : await tx
          .select({
            oldOfferId: offerSupersessions.oldOfferId,
            newOfferId: offerSupersessions.newOfferId,
          })
          .from(offerSupersessions)
          .where(
            inArray(
              offerSupersessions.oldOfferId,
              rows.map(({ id }) => id),
            ),
          );
  return {
    application,
    offers: rows,
    replaced: new Set(links.map(({ oldOfferId }) => oldOfferId)),
    replacements: new Set(links.map(({ newOfferId }) => newOfferId)),
    onboardingIds: onboarding.map(({ id }) => id),
    ...(await readDeadlines(tx, expertId, application.id)),
  };
}

type Scope = Awaited<ReturnType<typeof lockOfferScope>>;

/** An application can only have one of these at a time. */
const isLive = ({ status }: Offer) =>
  status === 'draft' || status === 'sent' || status === 'accepted';

type OfferEnd =
  | { status: 'expired' }
  | {
      status: 'withdrawn';
      cause: 'ops' | 'application_closed' | 'terms_changed' | 'expert_erased';
      actor: AgreementActor;
    };

/** Ending a draft is never an event, because the expert was never sent it. */
async function endOffer(
  tx: Tx,
  expertId: string,
  offer: Offer,
  end: OfferEnd,
  recordEvents = true,
): Promise<void> {
  const [ended] = await tx
    .update(offers)
    .set({ status: end.status })
    .where(and(eq(offers.id, offer.id), eq(offers.status, offer.status)))
    .returning({ id: offers.id });
  if (ended === undefined) throw stale();
  if (!recordEvents || offer.status === 'draft') return;
  const { applicationId } = offer;
  const event = { subjectType: 'offer' as const, subjectId: offer.id, expertId };
  if (end.status === 'expired') {
    await recordModuleEvent(tx, events, {
      ...event,
      actor: null,
      type: 'offer.expired',
      payload: { applicationId },
    });
  } else {
    await recordModuleEvent(tx, events, {
      ...event,
      actor: end.actor,
      type: 'offer.withdrawn',
      payload: { applicationId, cause: end.cause },
    });
  }
}

/** Checks that come before any write, including whether the expert can be sent terms. */
async function requireSendable(tx: Tx, scope: Scope, terms: OfferTermsInput): Promise<void> {
  const { application, clock } = scope;
  if (!(await isExpertAvailable(tx, application.expertId))) {
    throw accountBlocked('This expert cannot be sent an offer right now.');
  }
  if (application.projectId !== null) {
    const [project] = await tx
      .select({ status: projects.status })
      .from(projects)
      .where(eq(projects.id, application.projectId));
    if (project?.status !== 'active') {
      throw blocked('project_not_active', 'The project must be active to send an offer.');
    }
  }
  // Accepting is refused once the start date has passed, and nothing can replace
  // an unanswered offer. So the start date must not pass while the offer is open.
  // The clock is in UTC, so the first 10 characters of an ISO time are its date.
  const expiresOn = offerExpiresOn(clock, terms.expiresInDays);
  if (terms.startsOn !== null && terms.startsOn < expiresOn) {
    throw new AppError({
      code: 'BAD_REQUEST',
      reason: 'starts_before_expiry',
      message: `Choose a start date on or after ${expiresOn}, the day this offer expires. Otherwise the start date could pass before the expert answers, and they could no longer accept.`,
    });
  }
}

/** The UTC date an offer sent at `clock` expires on. */
function offerExpiresOn(clock: string, expiresInDays: number): string {
  return new Date(new Date(clock).getTime() + expiresInDays * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Whether another offer for this project could leave the expert stuck. Only one
 * agreement per project can be active. Experts can't withdraw one or agree to it
 * again, so a new one could also take away what another application needs.
 *
 * Another application's offer that was declined, or expired unanswered, is
 * fine. The caller holds the expert's user row `FOR UPDATE`. So does everything
 * that sends or answers an offer, or assigns someone, so this can't change
 * before the new offer is saved.
 */
async function hasProjectConflict(tx: Tx, scope: Scope): Promise<boolean> {
  const { application, clock } = scope;
  const { expertId, projectId } = application;
  if (projectId === null) return false;
  const [offer] = await tx
    .select({ id: offers.id })
    .from(offers)
    .innerJoin(applications, eq(applications.id, offers.applicationId))
    .where(
      and(
        eq(applications.expertId, expertId),
        ne(applications.id, application.id),
        eq(offers.projectId, projectId),
        or(
          and(eq(offers.status, 'sent'), not(isDueSql(clock))),
          and(
            eq(offers.status, 'accepted'),
            inArray(applications.status, ['onboarding', 'ready', 'staffed']),
          ),
        ),
      ),
    )
    .limit(1);
  if (offer !== undefined) return true;
  const [consent] = await tx
    .select({ id: projectConsents.id })
    .from(projectConsents)
    .where(
      and(
        eq(projectConsents.expertId, expertId),
        eq(projectConsents.projectId, projectId),
        eq(projectConsents.status, 'active'),
        sql`${projectConsents.expiresAt} > ${clock}::timestamptz`,
      ),
    )
    .limit(1);
  if (consent !== undefined) return true;
  const [assignment] = await tx
    .select({ id: projectAssignments.id })
    .from(projectAssignments)
    .where(
      and(
        eq(projectAssignments.expertId, expertId),
        eq(projectAssignments.projectId, projectId),
        eq(projectAssignments.status, 'active'),
      ),
    )
    .limit(1);
  return assignment !== undefined;
}

/** The caller records `offer.sent` once everything linked to the offer is saved. */
async function insertOffer(
  tx: Tx,
  scope: Scope,
  opsId: string,
  terms: OfferTermsInput,
): Promise<string> {
  const { application } = scope;
  const sentAt = new Date(scope.clock);
  const offerId = newId();
  await tx.insert(offers).values({
    ...pickTerms(terms),
    id: offerId,
    applicationId: application.id,
    projectId: application.projectId,
    status: 'sent',
    message: terms.message,
    sentAt,
    expiresAt: new Date(sentAt.getTime() + terms.expiresInDays * DAY_MS),
    createdBy: opsId,
  });
  return offerId;
}

async function recordSent(tx: Tx, scope: Scope, opsId: string, offerId: string): Promise<void> {
  const { application } = scope;
  await recordModuleEvent(tx, events, {
    actor: { id: opsId, role: 'ops' },
    type: 'offer.sent',
    subjectType: 'offer',
    subjectId: offerId,
    expertId: application.expertId,
    payload: { applicationId: application.id, projectId: application.projectId },
  });
}

/** Whether this is the same ops user sending the same offer again, such as after a lost reply. */
function isSameSend(offer: Offer, opsId: string, terms: OfferTermsInput): boolean {
  const { rateMinor, currency, rateUnit, hoursPerWeek, startsOn } = offer;
  return (
    offer.createdBy === opsId &&
    offer.sentAt !== null &&
    offer.expiresAt !== null &&
    offer.expiresAt.getTime() - offer.sentAt.getTime() === terms.expiresInDays * DAY_MS &&
    rateMinor === terms.rateMinor &&
    currency === terms.currency &&
    rateUnit === terms.rateUnit &&
    hoursPerWeek === terms.hoursPerWeek &&
    startsOn === terms.startsOn &&
    offer.message === terms.message
  );
}

/**
 * Sends an application's only offer. Nothing can be sent again, even after it
 * ends. Repeating the same request returns the same offer and changes nothing.
 */
export async function sendOffer(
  db: Db,
  { lifecycle }: OfferServices,
  input: { opsId: string; applicationId: string; terms: OfferTermsInput },
): Promise<{ offerId: string }> {
  const { opsId, terms } = input;
  const outcome = await retryableTransaction<Outcome<{ offerId: string }>>(db, async (tx) => {
    const scope = await lockOfferScope(tx, lifecycle, input);
    const { application } = scope;
    const [existing] = scope.offers;
    if (existing !== undefined && scope.offers.length === 1 && isSameSend(existing, opsId, terms)) {
      return { value: { offerId: existing.id } };
    }
    const live = scope.offers.find(isLive);
    if (live !== undefined && scope.due.has(live.id)) {
      await endOffer(tx, application.expertId, live, { status: 'expired' });
      return { refusal: offerExpired() };
    }
    if (existing !== undefined) throw offerLive();
    if (application.status !== 'passed') throw stale();
    await requireSendable(tx, scope, terms);
    if (await hasProjectConflict(tx, scope)) {
      throw blocked(
        'project_offer_exists',
        'This expert already has an offer, agreement or assignment for this project.',
      );
    }
    const offerId = await insertOffer(tx, scope, opsId, terms);
    await lifecycle.change(tx, application, { kind: 'offer_sent' });
    await recordSent(tx, scope, opsId, offerId);
    return { value: { offerId } };
  });
  return settle(outcome);
}

/** An offer that was sent. A withdrawn draft has no sent time, so it is never one. */
const wasSent = and(ne(offers.status, 'draft'), isNotNull(offers.sentAt));

/** Only offers that were sent, unless ops is withdrawing a draft. */
async function findOfferApplication(tx: Tx, offerId: string, options = { drafts: false }) {
  const [found] = await tx
    .select({ applicationId: offers.applicationId, expertId: applications.expertId })
    .from(offers)
    .innerJoin(applications, eq(applications.id, offers.applicationId))
    .where(and(eq(offers.id, offerId), options.drafts ? undefined : wasSent));
  if (found === undefined) throw notFound('offer');
  return found;
}

/** Locks an offer's scope and finds the offer in it again. */
async function lockOffer(
  tx: Tx,
  lifecycle: ApplicationLifecycle,
  input: { offerId: string; applicationId: string; opsId: string | null },
) {
  const scope = await lockOfferScope(tx, lifecycle, input);
  const offer = scope.offers.find(({ id }) => id === input.offerId);
  if (offer === undefined) throw stale();
  return { scope, offer };
}

/** Withdraws a draft, or an offer nobody has answered. The application keeps its status. */
export async function withdrawOffer(
  db: Db,
  { lifecycle }: OfferServices,
  { opsId, offerId }: { opsId: string; offerId: string },
): Promise<{ status: 'withdrawn' }> {
  const outcome = await retryableTransaction<Outcome<{ status: 'withdrawn' }>>(db, async (tx) => {
    const { applicationId, expertId } = await findOfferApplication(tx, offerId, { drafts: true });
    const { scope, offer } = await lockOffer(tx, lifecycle, { offerId, applicationId, opsId });
    if (offer.status === 'withdrawn') return { value: { status: 'withdrawn' } };
    if (offer.status === 'expired') throw offerExpired();
    if (offer.status !== 'sent' && offer.status !== 'draft') throw stale();
    if (scope.due.has(offer.id)) {
      await endOffer(tx, expertId, offer, { status: 'expired' });
      return { refusal: offerExpired() };
    }
    await endOffer(tx, expertId, offer, {
      status: 'withdrawn',
      cause: 'ops',
      actor: { id: opsId, role: 'ops' },
    });
    return { value: { status: 'withdrawn' } };
  });
  return settle(outcome);
}

/** Saves the expiry if the offer is due. Returns whether it changed. Safe to repeat. */
export function expireOfferIfDue(
  db: Db,
  { lifecycle }: Pick<OfferServices, 'lifecycle'>,
  offerId: string,
): Promise<boolean> {
  return retryableTransaction(db, async (tx) => {
    const { applicationId, expertId } = await findOfferApplication(tx, offerId);
    const { scope, offer } = await lockOffer(tx, lifecycle, {
      offerId,
      applicationId,
      opsId: null,
    });
    if (!scope.due.has(offer.id)) return false;
    await endOffer(tx, expertId, offer, { status: 'expired' });
    return true;
  });
}

/** Tells the provider slice, then updates every application whose steps can change. */
async function afterTermsChange(
  tx: Tx,
  { lifecycle, termsChanged }: OfferServices,
  scope: Scope,
  actor: AgreementActor,
): Promise<void> {
  const { application, clock } = scope;
  const { expertId } = application;
  await termsChanged(tx, { expertId, actor });
  // Only moves applications in onboarding, so a ready one stays as it is.
  for (const applicationId of [...new Set([application.id, ...scope.onboardingIds])].sort()) {
    await lifecycle.advance(tx, { expertId, applicationId, clock });
  }
}

const AGREED_STATUSES: readonly ApplicationStatus[] = ['onboarding', 'ready'];

/** Whether the text saved when this offer was accepted is exactly what was just sent back. */
async function acceptedThisText(
  tx: Tx,
  expertId: string,
  offerId: string,
  shown: { agreementHash: string; requirementsRevision: number | null },
): Promise<boolean> {
  const saved = await tx
    .select({
      text: agreementAddenda.termsText,
      requirementsRevision: agreementAddenda.requirementsRevision,
    })
    .from(agreementAddenda)
    .where(and(eq(agreementAddenda.expertId, expertId), eq(agreementAddenda.offerId, offerId)));
  const [only] = saved;
  return (
    saved.length === 1 &&
    typeof only?.text === 'string' &&
    only.requirementsRevision === shown.requirementsRevision &&
    createHash('sha256').update(only.text).digest('hex') === shown.agreementHash
  );
}

/** Accepting also needs the hash of the text the expert was shown. */
export async function respondToOffer(
  db: Db,
  services: OfferServices,
  input: z.output<typeof respondToOfferSchema> & { expertId: string },
): Promise<{ status: 'accepted' | 'declined' }> {
  const { expertId, offerId } = input;
  const { lifecycle, agreements } = services;
  const status = input.response === 'accept' ? 'accepted' : 'declined';
  const outcome = await retryableTransaction<Outcome<{ status: 'accepted' | 'declined' }>>(
    db,
    async (tx) => {
      const found = await findOfferApplication(tx, offerId);
      if (found.expertId !== expertId) throw notFound('offer');
      const { scope, offer } = await lockOffer(tx, lifecycle, {
        offerId,
        applicationId: found.applicationId,
        opsId: null,
      });
      const { application, clock } = scope;
      const respondedAt = new Date(clock);
      if (!(await isExpertAvailable(tx, expertId, status === 'declined'))) {
        throw accountBlocked(
          'Your account cannot be changed right now. experts@aptura.example is a demo placeholder and is not monitored.',
        );
      }
      if (offer.status === status) {
        if (
          input.response === 'accept' &&
          !(await acceptedThisText(tx, expertId, offer.id, input))
        ) {
          throw stale(
            'You already accepted this offer. Reload the page to see what you agreed to.',
          );
        }
        return { value: { status } };
      }
      if (offer.status === 'expired') throw offerExpired();
      if (offer.status !== 'sent') throw stale('This offer is no longer open. Reload the page.');
      if (scope.due.has(offer.id)) {
        await endOffer(tx, expertId, offer, { status: 'expired' });
        return { refusal: offerExpired() };
      }
      // A replacement never changes the application's status.
      const isReplacement = scope.replacements.has(offer.id);
      const canAnswer = isReplacement
        ? AGREED_STATUSES.includes(application.status)
        : application.status === 'offered';
      if (!canAnswer || offer.projectId !== application.projectId) throw stale();

      const actor = { id: expertId, role: 'expert' as const };
      await tx
        .update(offers)
        .set({ status, respondedAt })
        .where(and(eq(offers.id, offer.id), eq(offers.status, 'sent')));
      await recordModuleEvent(tx, events, {
        actor,
        type: status === 'accepted' ? 'offer.accepted' : 'offer.declined',
        subjectType: 'offer',
        subjectId: offer.id,
        expertId,
        payload: { applicationId: application.id },
      });
      if (input.response === 'decline') {
        if (!isReplacement) await lifecycle.change(tx, application, { kind: 'offer_declined' });
        return { value: { status } };
      }
      await agreements.give(tx, {
        expertId,
        source: { kind: 'offer', id: offer.id },
        applicationId: application.id,
        projectId: offer.projectId,
        terms: pickTerms(offer),
        requirementsRevision: input.requirementsRevision,
        agreementHash: input.agreementHash,
        acceptedAt: respondedAt,
        clock,
      });
      if (!isReplacement) await lifecycle.change(tx, application, { kind: 'offer_accepted' });
      await afterTermsChange(tx, services, scope, actor);
      return { value: { status } };
    },
  );
  return settle(outcome);
}

/**
 * The newest offer in the chain the expert first accepted. It may be accepted,
 * or a replacement with any status.
 */
function currentOffer(scope: Scope): Offer | undefined {
  return scope.offers.find(
    ({ id, status }) =>
      !scope.replaced.has(id) && (status === 'accepted' || scope.replacements.has(id)),
  );
}

/**
 * Sends new terms for an application in onboarding or ready. Cancels unused
 * consent to the old terms and ends the old offer, but keeps its history. Also
 * used to send again after a replacement ends without being accepted.
 */
export async function replaceOffer(
  db: Db,
  services: OfferServices,
  input: {
    opsId: string;
    applicationId: string;
    expectedOfferId: string;
    expectedConsentId: string | null;
    terms: OfferTermsInput;
  },
): Promise<{ offerId: string }> {
  const { opsId, terms } = input;
  const { lifecycle, agreements } = services;
  const outcome = await retryableTransaction<Outcome<{ offerId: string }>>(db, async (tx) => {
    const scope = await lockOfferScope(tx, lifecycle, input);
    const { application, clock } = scope;
    const { expertId } = application;
    const current = currentOffer(scope);
    if (current !== undefined && scope.due.has(current.id)) {
      await endOffer(tx, expertId, current, { status: 'expired' });
      return { refusal: offerExpired() };
    }
    if (!AGREED_STATUSES.includes(application.status)) throw stale();
    if (current === undefined || current.id !== input.expectedOfferId) throw stale();
    // Only an accepted offer can be replaced while it is still live. Any other
    // live offer, including a draft, must be withdrawn first.
    if (scope.offers.some((offer) => isLive(offer) && offer.status !== 'accepted')) {
      throw offerLive();
    }
    if (current.projectId !== application.projectId) {
      throw stale("This offer's project does not match the job, so its terms cannot be replaced.");
    }
    await requireSendable(tx, scope, terms);

    const source = { kind: 'offer' as const, id: current.id };
    const consentId = await agreements.lockActiveConsent(tx, { expertId, source, clock });
    // From here, refusals are returned, not thrown, because the line above may
    // have saved an expiry.
    if (consentId !== input.expectedConsentId) return { refusal: stale() };

    const actor = { id: opsId, role: 'ops' as const };
    if (current.status === 'accepted') {
      if (current.respondedAt === null) throw new Error('An accepted offer has no response time');
      const hasText = await agreements.saveEarlierText(tx, {
        expertId,
        offerId: current.id,
        terms: pickTerms(current),
      });
      if (!hasText) {
        return {
          refusal: stale(
            'The text the expert agreed to is missing, so these terms cannot be replaced.',
          ),
        };
      }
      await agreements.cancelConsentForSource(tx, {
        expertId,
        source,
        cause: 'terms_changed',
        actor,
        recordEvents: true,
        clock,
      });
      await endOffer(tx, expertId, current, { status: 'withdrawn', cause: 'terms_changed', actor });
    }
    const offerId = await insertOffer(tx, scope, opsId, terms);
    await tx
      .insert(offerSupersessions)
      .values({ oldOfferId: current.id, newOfferId: offerId, createdBy: opsId });
    await recordSent(tx, scope, opsId, offerId);
    await afterTermsChange(tx, services, scope, actor);
    return { value: { offerId } };
  });
  return settle(outcome);
}

export function createOfferActions(agreements: ProjectAgreements): OfferActions {
  return {
    async cancelOffersForApplication(tx, input) {
      const { expertId, applicationId, cause, actor, recordEvents } = input;
      const [owned] = await tx
        .select({ id: applications.id })
        .from(applications)
        .where(and(eq(applications.id, applicationId), eq(applications.expertId, expertId)));
      if (owned === undefined) throw notFound('application');
      const rows = await tx
        .select()
        .from(offers)
        .where(eq(offers.applicationId, applicationId))
        .orderBy(asc(offers.id))
        .for('no key update');
      const { clock, due } = await readDeadlines(tx, expertId, applicationId);
      for (const offer of rows) {
        if (due.has(offer.id)) {
          await endOffer(tx, expertId, offer, { status: 'expired' }, recordEvents);
        } else if (offer.status === 'sent' || offer.status === 'draft') {
          const end = { status: 'withdrawn' as const, cause, actor };
          await endOffer(tx, expertId, offer, end, recordEvents);
        }
      }
      for (const { id } of rows) {
        await agreements.cancelConsentForSource(tx, {
          expertId,
          source: { kind: 'offer', id },
          cause,
          actor,
          recordEvents,
          clock,
        });
      }
    },

    async readCurrentOfferTerms(tx, expertId) {
      const rows = await tx
        .select({ offer: offers })
        .from(offers)
        .innerJoin(applications, eq(applications.id, offers.applicationId))
        .where(
          and(
            eq(applications.expertId, expertId),
            eq(offers.status, 'accepted'),
            inArray(applications.status, ['onboarding', 'ready', 'staffed']),
          ),
        )
        .orderBy(asc(offers.id));
      return rows.map(({ offer }) => ({ offerId: offer.id, terms: pickTerms(offer) }));
    },
  };
}

/**
 * For signing: `readCurrentOfferTerms`, with the exact text saved when each
 * offer was accepted. Throws if an offer doesn't have exactly one saved text,
 * because the text must never be rebuilt. Takes no locks. The caller holds the
 * expert's user row `FOR UPDATE`.
 */
export async function readOfferTermsForContract(
  tx: Tx,
  expertId: string,
): Promise<readonly OfferTermsForContract[]> {
  const rows = await tx
    .select({ offer: offers, text: agreementAddenda.termsText })
    .from(offers)
    .innerJoin(applications, eq(applications.id, offers.applicationId))
    .leftJoin(
      agreementAddenda,
      and(eq(agreementAddenda.offerId, offers.id), eq(agreementAddenda.expertId, expertId)),
    )
    .where(
      and(
        eq(applications.expertId, expertId),
        eq(offers.status, 'accepted'),
        inArray(applications.status, ['onboarding', 'ready', 'staffed']),
      ),
    )
    .orderBy(asc(offers.id));
  const seen = new Set<string>();
  return rows.map(({ offer, text }) => {
    if (text === null || seen.has(offer.id)) {
      throw new Error('An accepted offer does not have exactly one saved text');
    }
    seen.add(offer.id);
    return { offerId: offer.id, terms: pickTerms(offer), text };
  });
}

/** Who and what the offer is for, so ops can check before sending. Never includes drafts. */
export async function readOfferTarget(
  db: Db,
  applicationId: string,
): Promise<{
  expertName: string;
  jobTitle: string;
  projectName: string | null;
  applicationStatus: ApplicationStatus;
  offerStatus: OfferStatus | null;
}> {
  const [row] = await db
    .select({
      expertName: users.fullName,
      jobTitle: jobs.title,
      projectName: projects.name,
      applicationStatus: applications.status,
      offerStatus: offers.status,
    })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .innerJoin(users, and(eq(users.id, applications.expertId), isNull(users.anonymizedAt)))
    .leftJoin(projects, eq(projects.id, jobs.projectId))
    .leftJoin(offers, and(eq(offers.applicationId, applications.id), wasSent))
    .where(eq(applications.id, applicationId))
    .orderBy(sql`${offers.sentAt} DESC NULLS LAST`)
    .limit(1);
  if (row === undefined) throw notFound('application');
  return row;
}

/** Only a single advertised rate sets the amount. A range sets the currency and unit. */
export async function readOfferDefaults(
  db: Db,
  applicationId: string,
): Promise<{ pay: JobPay | null; defaults: PayDefault | null }> {
  const [job] = await db
    .select({
      rateMinMinor: jobs.rateMinMinor,
      rateMaxMinor: jobs.rateMaxMinor,
      rateCurrency: jobs.rateCurrency,
      rateUnit: jobs.rateUnit,
    })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(eq(applications.id, applicationId));
  if (job === undefined) throw notFound('application');
  const pay = jobPay(job);
  const defaults = payDefaultFromListing(pay);
  if (pay === null || defaults === null || pay.minMinor === pay.maxMinor) return { pay, defaults };
  return { pay, defaults: { ...defaults, rateMinor: null } };
}

export interface MyOffer {
  id: string;
  jobTitle: string;
  projectName: string | null;
  /** Shows `expired` as soon as it is due, even before that is saved. */
  status: OfferStatus;
  terms: AgreedTerms;
  payText: string;
  message: string | null;
  sentAt: Date | null;
  expiresAt: Date | null;
  respondedAt: Date | null;
  /** New terms for an application already agreed. Declining it keeps the application open. */
  replacesEarlierOffer: boolean;
  /** What accepting would agree to now. Null unless the offer is open. */
  agreement: Agreement | null;
  /** The text saved when they first accepted it. */
  agreedText: string | null;
}

/** The signed-in expert's own offers, newest first. Named fields only. */
export function readMyOffers(
  db: Db,
  agreements: ProjectAgreements,
  expertId: string,
): Promise<MyOffer[]> {
  // One snapshot, so the test list always matches its revision.
  return db.transaction(
    async (tx) => {
      // First, so it starts the snapshot and comes before any private data.
      await requirePrivateReadAccess(tx, expertId);
      const clock = await readDecisionClock(tx);
      const rows = await tx
        .select({
          offer: offers,
          due: isDueSql(clock),
          jobTitle: jobs.title,
          projectName: projects.name,
          replacedOfferId: offerSupersessions.oldOfferId,
        })
        .from(offers)
        .innerJoin(applications, eq(applications.id, offers.applicationId))
        .innerJoin(jobs, eq(jobs.id, applications.jobId))
        .innerJoin(users, and(eq(users.id, applications.expertId), isNull(users.anonymizedAt)))
        .leftJoin(projects, eq(projects.id, offers.projectId))
        .leftJoin(offerSupersessions, eq(offerSupersessions.newOfferId, offers.id))
        .where(and(eq(applications.expertId, expertId), wasSent))
        .orderBy(desc(offers.sentAt), desc(offers.id));
      const texts = new Map<string, string | null>();
      const saved = await tx
        .select({ offerId: agreementAddenda.offerId, text: agreementAddenda.termsText })
        .from(agreementAddenda)
        .where(eq(agreementAddenda.expertId, expertId))
        .orderBy(asc(agreementAddenda.acceptedAt), asc(agreementAddenda.id));
      for (const { offerId, text } of saved) {
        if (offerId !== null && !texts.has(offerId)) texts.set(offerId, text);
      }
      const result: MyOffer[] = [];
      for (const { offer, due, jobTitle, projectName, replacedOfferId } of rows) {
        const status = due ? 'expired' : offer.status;
        const terms = pickTerms(offer);
        result.push({
          id: offer.id,
          jobTitle,
          projectName,
          status,
          terms,
          payText: payTermsText(terms),
          message: offer.message,
          sentAt: offer.sentAt,
          expiresAt: offer.expiresAt,
          respondedAt: offer.respondedAt,
          replacesEarlierOffer: replacedOfferId !== null,
          agreement:
            status === 'sent'
              ? await agreements.read(tx, {
                  expertId,
                  source: { kind: 'offer', id: offer.id },
                  applicationId: offer.applicationId,
                  projectId: offer.projectId,
                  terms,
                })
              : null,
          agreedText: texts.get(offer.id) ?? null,
        });
      }
      return result;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
