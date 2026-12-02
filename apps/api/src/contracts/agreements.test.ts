import { createHash } from 'node:crypto';
import {
  agreementAddenda,
  applications,
  applicationSteps,
  assessmentAttempts,
  assessments,
  assessmentTimestampText,
  contracts,
  contractTemplates,
  events,
  expertProfiles,
  files,
  identityVerifications,
  jobs,
  newId,
  offers,
  offerSupersessions,
  outboxMessages,
  projectConsents,
  projectInvitations,
  projects,
  projectStaffingState,
  projectTestRequirements,
  users,
  type ApplicationStatus,
  type Db,
} from '@aptura/db';
import { RATE_UNITS } from '@aptura/db/enums';
import { asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeContractTemplate,
  makeJob,
  makeJobStep,
  makeProject,
} from '../../../../packages/db/src/testing/fixtures.js';
import type { Context } from '../context.js';
import type * as Consent from '../core/pipeline/consent.js';
import { readDecisionClock } from '../core/pipeline/consent.js';
import { MSA_TEMPLATE_KEY } from '../core/pipeline/proof.js';
import type * as Terms from '../core/pipeline/terms.js';
import { agreedTermsText, NO_VOLUME_PROMISE, payTermsText } from '../core/pipeline/terms.js';
import { buildJobHandlers } from '../job-handlers.js';
import { applicationLifecycle } from '../modules/applications/lifecycle.js';
import { createOfferProcedures } from '../modules/onboarding/offer-procedures.js';
import type { OfferTermsInput } from '../modules/onboarding/offer-schemas.js';
import {
  createOfferActions,
  expireOfferIfDue,
  readMyOffers,
  readOfferDefaults,
  replaceOffer,
  respondToOffer,
  sendOffer,
  withdrawOffer,
  type OfferServices,
} from '../modules/onboarding/offers.js';
import { createConsentProcedures } from '../modules/staffing/consent-procedures.js';
import {
  projectAgreements,
  readMyConsents,
  reconfirmConsent,
  withdrawConsent,
} from '../modules/staffing/consent.js';
import { createTestApp } from '../testing/app.js';
import { insertUser, useTestDatabase } from '../testing/database.js';
import { lockRace, userForUpdate } from '../testing/lock-race.js';
import { createCallerFactory, router } from '../trpc.js';
import { ignoreTermsChanged } from './agreements.js';

// These run as normal, unless a test changes the wording or sets the time.
vi.mock('../core/pipeline/terms.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Terms>();
  return { ...actual, agreedTermsText: vi.fn(actual.agreedTermsText) };
});
vi.mock('../core/pipeline/consent.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Consent>();
  return { ...actual, readDecisionClock: vi.fn(actual.readDecisionClock) };
});

const database = useTestDatabase();
const DAY_MS = 86_400_000;

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');

function only<T>(rows: readonly T[]): T {
  const [row] = rows;
  if (row === undefined || rows.length !== 1) throw new Error('Expected exactly one row');
  return row;
}

let msa: ReturnType<typeof makeMsa> | undefined;
async function makeMsa(opsId: string) {
  const made = await makeContractTemplate(database.db, opsId);
  await database.db
    .update(contractTemplates)
    .set({ key: MSA_TEMPLATE_KEY })
    .where(eq(contractTemplates.id, made.template.id));
  return made;
}

const services: OfferServices = {
  lifecycle: applicationLifecycle,
  agreements: projectAgreements,
  termsChanged: ignoreTermsChanged,
};
const offerActions = createOfferActions(projectAgreements);

const terms: OfferTermsInput = {
  rateMinor: 11_000,
  currency: 'EUR',
  rateUnit: 'task',
  hoursPerWeek: 10,
  startsOn: null,
  message: 'We would like to work with you.',
  expiresInDays: 7,
};
const agreed = {
  rateMinor: 11_000,
  currency: 'EUR',
  rateUnit: 'task',
  hoursPerWeek: 10,
  startsOn: null,
} as const;

function utcDate(daysFromNow: number): string {
  return new Date(Date.now() + daysFromNow * DAY_MS).toISOString().slice(0, 10);
}

async function scenario(
  options: { status?: ApplicationStatus; evergreen?: boolean; test?: boolean } = {},
) {
  const db = database.db;
  const [expert, ops] = await Promise.all([insertUser(db, 'expert'), insertUser(db, 'ops')]);
  const project = await makeProject(db, ops.id);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  const projectId = options.evergreen === true ? null : project.id;
  const job = await makeJob(db, ops.id, projectId);
  const made = options.test === true ? await makeAssessment(db, ops.id) : null;
  // Reconcile only treats a step as a project test if its job step says so.
  const ownStep =
    made === null ? null : await makeJobStep(db, job.id, 1, 'project_test', made.assessment.id);
  const application = await makeApplication(db, expert.id, job.id);
  await db
    .update(applications)
    .set({ status: options.status ?? 'passed', submittedAt: new Date() })
    .where(eq(applications.id, application.id));

  const send = (input = terms, on: Db = db) =>
    sendOffer(on, services, { opsId: ops.id, applicationId: application.id, terms: input });
  /** The hash shown with an open offer. A repeat sends the saved text's. */
  const shownOfferHash = async (offerId: string) => {
    const offers = await readMyOffers(db, projectAgreements, expert.id);
    const shown = offers.find(({ id }) => id === offerId);
    return shown?.agreement?.agreementHash ?? hashOf(shown?.agreedText ?? 'not shown');
  };
  /** The hash shown with "Agree again". Once it is usable, a repeat sends the saved text's. */
  const shownConsentHash = async (consentId: string) => {
    const shown = (await readMyConsents(db, expert.id)).find(({ id }) => id === consentId);
    return shown?.agreeAgain?.agreementHash ?? hashOf(shown?.agreedText ?? 'not shown');
  };
  const respond = async (
    offerId: string,
    response: 'accept' | 'decline' = 'accept',
    requirementsRevision: number | null = projectId === null ? null : 1,
    on: Db = db,
    shownHash?: string,
  ) =>
    respondToOffer(on, services, {
      expertId: expert.id,
      offerId,
      requirementsRevision,
      ...(response === 'accept'
        ? { response, agreementHash: shownHash ?? (await shownOfferHash(offerId)) }
        : { response }),
    });
  const replace = (
    expectedOfferId: string,
    expectedConsentId: string | null,
    input = { ...terms, rateMinor: 12_000 },
    on: Db = db,
  ) =>
    replaceOffer(on, services, {
      opsId: ops.id,
      applicationId: application.id,
      expectedOfferId,
      expectedConsentId,
      terms: input,
    });
  const reconfirm = async (
    consentId: string,
    requirementsRevision = 1,
    on: Db = db,
    shownHash?: string,
  ) =>
    reconfirmConsent(on, applicationLifecycle, {
      expertId: expert.id,
      consentId,
      requirementsRevision,
      agreementHash: shownHash ?? (await shownConsentHash(consentId)),
    });
  const close = (recordEvents = true) =>
    db.transaction((tx) =>
      offerActions.cancelOffersForApplication(tx, {
        expertId: expert.id,
        applicationId: application.id,
        cause: 'application_closed',
        actor: { id: expert.id, role: 'expert' },
        recordEvents,
      }),
    );
  const setStatus = (status: ApplicationStatus) =>
    db.update(applications).set({ status }).where(eq(applications.id, application.id));
  const setCounters = (
    counters: { consentGeneration?: number; requirementsRevision?: number },
    on: Db = db,
  ) =>
    // Like the real project actions, this takes the project lock first.
    on.transaction(async (tx) => {
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, project.id))
        .for('no key update');
      await tx
        .insert(projectStaffingState)
        .values({ projectId: project.id, ...counters })
        .onConflictDoUpdate({ target: projectStaffingState.projectId, set: counters });
    });
  /** A sent offer from earlier. Sent terms are frozen, so its dates are set when it is added. */
  async function insertSent(
    set: { expiresAt?: Date | SQL; startsOn?: string } = {},
    replaces: string | null = null,
  ) {
    const offerId = newId();
    const sentAt = new Date(Date.now() - 8 * DAY_MS);
    await db.insert(offers).values({
      ...agreed,
      id: offerId,
      applicationId: application.id,
      projectId,
      status: 'sent',
      sentAt,
      expiresAt: new Date(Date.now() + DAY_MS),
      createdBy: ops.id,
      ...set,
    });
    if (replaces === null) await setStatus('offered');
    else {
      await db
        .insert(offerSupersessions)
        .values({ oldOfferId: replaces, newOfferId: offerId, createdBy: ops.id });
    }
    return offerId;
  }
  const insertDue = (replaces: string | null = null) =>
    insertSent({ expiresAt: new Date(Date.now() - 1_000) }, replaces);

  /** A draft from before offers were sent straight away. */
  async function insertDraft() {
    const draft = { ...agreed, applicationId: application.id, projectId, createdBy: ops.id };
    return only(await db.insert(offers).values(draft).returning()).id;
  }

  /** An active consent. By default, its 30 days are over. Only its dates differ from its source. */
  async function insertConsent(
    source: { offerId: string } | { invitationId: string },
    expiresAt: string = new Date(Date.now() - 10 * DAY_MS).toISOString(),
  ) {
    const id = newId();
    await db.insert(projectConsents).values({
      ...agreed,
      ...source,
      id,
      expertId: expert.id,
      projectId: project.id,
      consentGeneration: 1,
      requirementsRevision: 1,
      acceptedAt: new Date(Date.now() - 40 * DAY_MS),
      // Raw SQL, because a JavaScript date would drop the microseconds.
      expiresAt: sql`${expiresAt}::timestamptz`,
    });
    return id;
  }
  const insertDueConsent = (offerId: string) => insertConsent({ offerId });

  /** Offers accepted by the old flow have no agreement text. */
  async function insertAccepted(
    offerProjectId: string | null,
    acceptedAt: Date | SQL = new Date(),
  ) {
    const id = newId();
    await db.insert(offers).values({
      ...agreed,
      id,
      applicationId: application.id,
      projectId: offerProjectId,
      status: 'accepted',
      sentAt: acceptedAt,
      respondedAt: acceptedAt,
      createdBy: ops.id,
    });
    return id;
  }

  /** The identity check and signed agreement that every application needs to be ready. */
  async function finishProof() {
    const { template, version } = await (msa ??= makeMsa(ops.id));
    const fileId = newId();
    await db.insert(identityVerifications).values({
      expertId: expert.id,
      provider: 'fake',
      providerReference: newId(),
      status: 'approved',
      completedAt: new Date(),
    });
    await db.insert(files).values({
      id: fileId,
      ownerUserId: expert.id,
      kind: 'contract',
      storageKey: `test/${fileId}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 1,
      uploadedAt: new Date(),
    });
    await db.insert(contracts).values({
      expertId: expert.id,
      templateId: template.id,
      templateVersionId: version.id,
      status: 'signed',
      signedAt: new Date(),
      signedFileId: fileId,
      signedSha256: 'a'.repeat(64),
      signerName: 'Ada Lovelace',
    });
  }

  /** A failed attempt at a new step for this test. `correct` changes it to a pass. */
  async function insertAttempt(
    made: Awaited<ReturnType<typeof makeAssessment>>,
    target: { id: string; jobId: string },
    jobStepId: string,
  ) {
    const step = await makeApplicationStep(db, target, jobStepId);
    const attemptId = newId();
    const decidedAt = new Date(Date.now() - 60_000);
    await db.insert(assessmentAttempts).values({
      id: attemptId,
      expertId: expert.id,
      assessmentId: made.assessment.id,
      assessmentVersionId: made.version.id,
      applicationId: target.id,
      applicationStepId: step.id,
      attemptNumber: 1,
      status: 'graded',
      startedAt: decidedAt,
      submittedAt: decidedAt,
      gradedAt: decidedAt,
      finalScore: 10,
      passed: false,
    });
    const correct = async () => {
      await db
        .update(assessmentAttempts)
        .set({ passed: true, finalScore: 90 })
        .where(eq(assessmentAttempts.id, attemptId));
    };
    const readStep = async () =>
      only(await db.select().from(applicationSteps).where(eq(applicationSteps.id, step.id)));
    return { attemptId, correct, readStep };
  }

  /** A failed attempt at this job's own test. */
  async function attemptOwnTest() {
    if (made === null || ownStep === null) throw new Error('This job has no test');
    return insertAttempt(made, application, ownStep.id);
  }

  /** An identity step on this application, so it becomes ready once the proof is done. */
  async function insertIdentityStep() {
    const jobStep = await makeJobStep(db, job.id, 1, 'identity');
    const step = await makeApplicationStep(db, application, jobStep.id);
    const readStep = async () =>
      only(await db.select().from(applicationSteps).where(eq(applicationSteps.id, step.id)));
    return { readStep };
  }

  /** Another application and its own test. The attempt has already failed. */
  async function attemptOtherTest(status: ApplicationStatus, kind: 'assessment' | 'project_test') {
    const otherMade = await makeAssessment(db, ops.id);
    const otherJob = await makeJob(db, ops.id);
    const jobStep = await makeJobStep(db, otherJob.id, 1, kind, otherMade.assessment.id);
    const other = await makeApplication(db, expert.id, otherJob.id);
    await db
      .update(applications)
      .set({ status, submittedAt: new Date() })
      .where(eq(applications.id, other.id));
    return insertAttempt(otherMade, other, jobStep.id);
  }

  /**
   * A sent offer on another of the expert's applications, for the same project.
   * Send now refuses this if it could leave the expert stuck. This adds one
   * directly, as if it was sent before that rule, so these tests still check
   * that Accept protects the expert by itself.
   */
  async function offerOnOtherJob() {
    const otherJob = await makeJob(db, ops.id, project.id);
    const other = await makeApplication(db, expert.id, otherJob.id);
    await db
      .update(applications)
      .set({ status: 'offered', submittedAt: new Date() })
      .where(eq(applications.id, other.id));
    const { expiresInDays, ...agreedTerms } = terms;
    const offerId = newId();
    const sentAt = new Date();
    await db.insert(offers).values({
      ...agreedTerms,
      id: offerId,
      rateMinor: 20_000,
      applicationId: other.id,
      projectId: project.id,
      status: 'sent',
      sentAt,
      expiresAt: new Date(sentAt.getTime() + expiresInDays * 24 * 60 * 60 * 1000),
      createdBy: ops.id,
    });
    const read = async () => {
      const [offer] = await db.select().from(offers).where(eq(offers.id, offerId));
      const [saved] = await db.select().from(applications).where(eq(applications.id, other.id));
      return { offer: offer?.status, application: saved?.status };
    };
    return { offerId, read };
  }

  async function state() {
    const offerRows = await db
      .select()
      .from(offers)
      .where(eq(offers.applicationId, application.id))
      .orderBy(asc(offers.id));
    const consents = await db
      .select()
      .from(projectConsents)
      .where(eq(projectConsents.expertId, expert.id))
      .orderBy(asc(projectConsents.acceptedAt), asc(projectConsents.id));
    const addenda = await db
      .select()
      .from(agreementAddenda)
      .where(eq(agreementAddenda.expertId, expert.id))
      .orderBy(asc(agreementAddenda.acceptedAt), asc(agreementAddenda.id));
    const [saved] = await db
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, application.id));
    const eventRows = await db
      .select({ id: events.id, type: events.type, payload: events.payload })
      .from(events)
      .where(eq(events.expertId, expert.id));
    const links = await db
      .select({ old: offerSupersessions.oldOfferId, next: offerSupersessions.newOfferId })
      .from(offerSupersessions)
      .where(
        inArray(offerSupersessions.oldOfferId, [newId(), ...offerRows.map((offer) => offer.id)]),
      );
    const queued = await db
      .select({ eventId: sql<string>`${outboxMessages.payload}->>'eventId'` })
      .from(outboxMessages)
      .where(eq(outboxMessages.jobName, 'notification.dispatch'));
    return {
      offers: offerRows,
      consents,
      addenda,
      links,
      status: saved?.status,
      events: eventRows.map(({ type, payload }) => ({ type, payload })),
      types: eventRows.map(({ type }) => type).sort(),
      dispatched: eventRows.filter(({ id }) => queued.some(({ eventId }) => eventId === id)).length,
    };
  }

  /** An accepted project offer and its consent. */
  async function accepted(input = terms) {
    const { offerId } = await send(input);
    await respond(offerId);
    const [consent] = (await state()).consents;
    if (consent === undefined) throw new Error('Missing consent');
    return { offerId, consentId: consent.id };
  }

  return {
    accepted,
    application,
    attemptOtherTest,
    attemptOwnTest,
    close,
    expert,
    finishProof,
    insertAccepted,
    insertConsent,
    insertDraft,
    insertDue,
    insertDueConsent,
    insertIdentityStep,
    insertSent,
    job,
    made,
    offerOnOtherJob,
    ops,
    project,
    reconfirm,
    replace,
    respond,
    send,
    setCounters,
    setStatus,
    shownConsentHash,
    shownOfferHash,
    state,
  };
}

const reason = (value: string) => ({ reason: value });

describe('sending an offer', () => {
  it.each(RATE_UNITS)('saves complete %s terms, and no pay in any event', async (rateUnit) => {
    const s = await scenario();
    const { offerId } = await s.send({ ...terms, rateUnit });
    const sent = await s.state();
    expect(sent.offers).toMatchObject([
      {
        id: offerId,
        projectId: s.project.id,
        status: 'sent',
        rateMinor: 11_000,
        currency: 'EUR',
        rateUnit,
        hoursPerWeek: 10,
        startsOn: null,
        createdBy: s.ops.id,
      },
    ]);
    const [offer] = sent.offers;
    expect(offer?.expiresAt?.getTime()).toBe((offer?.sentAt?.getTime() ?? 0) + 7 * DAY_MS);
    expect(sent.status).toBe('offered');
    expect(sent.events).toEqual([
      { type: 'offer.sent', payload: { applicationId: s.application.id, projectId: s.project.id } },
    ]);

    await s.respond(offerId);
    const saved = await s.state();
    expect(saved.status).toBe('onboarding');
    expect(saved.consents).toMatchObject([
      {
        ...agreed,
        rateUnit,
        offerId,
        invitationId: null,
        projectId: s.project.id,
        consentGeneration: 1,
        requirementsRevision: 1,
        status: 'active',
      },
    ]);
    const [consent] = saved.consents;
    expect(consent?.expiresAt.getTime()).toBe((consent?.acceptedAt.getTime() ?? 0) + 30 * DAY_MS);
    expect(saved.offers[0]?.respondedAt).toEqual(consent?.acceptedAt);
    expect(saved.addenda).toMatchObject([
      { offerId, consentId: consent?.id, acceptedAt: consent?.acceptedAt, testAssessmentIds: [] },
    ]);
    const text = saved.addenda[0]?.termsText ?? '';
    expect(text).toContain(agreedTermsText({ ...agreed, rateUnit }));
    expect(text).toContain('Project: Atlas');
    expect(text.includes(NO_VOLUME_PROMISE)).toBe(rateUnit === 'task' || rateUnit === 'case');
    expect(saved.types).toEqual(['offer.accepted', 'offer.sent', 'project_consent.given']);
    expect(saved.dispatched).toBe(3);
    expect(saved.events).toContainEqual({
      type: 'project_consent.given',
      payload: { projectId: s.project.id, source: 'offer', sourceId: offerId, renewed: false },
    });
    expect(JSON.stringify(saved.events)).not.toMatch(/rate|currency|EUR|11000|hours|message/i);
  });

  it('keeps blank terms blank', async () => {
    const s = await scenario();
    await s.send({ ...terms, hoursPerWeek: null, message: null });
    expect((await s.state()).offers).toMatchObject([
      { hoursPerWeek: null, startsOn: null, message: null },
    ]);
  });

  it('refuses a second live offer, a wrong status and an inactive project', async () => {
    const live = await scenario();
    const first = await live.send();
    expect(await live.send()).toEqual(first);
    await expect(live.send({ ...terms, rateMinor: 12_000 })).rejects.toMatchObject(
      reason('offer_live'),
    );
    expect((await live.state()).offers).toHaveLength(1);

    const early = await scenario({ status: 'in_assessment' });
    await expect(early.send()).rejects.toMatchObject(reason('stale_state'));
    const paused = await scenario();
    await database.db
      .update(projects)
      .set({ status: 'paused' })
      .where(eq(projects.id, paused.project.id));
    await expect(paused.send()).rejects.toMatchObject(reason('project_not_active'));
    for (const s of [early, paused]) {
      expect(await s.state()).toMatchObject({ offers: [], events: [] });
    }
  });

  it('checks the start date on the database clock, in UTC', async () => {
    const s = await scenario();
    await expect(s.send({ ...terms, startsOn: utcDate(-1) })).rejects.toMatchObject(
      reason('starts_before_expiry'),
    );
    await s.send({ ...terms, startsOn: utcDate(7) });
    expect((await s.state()).offers).toHaveLength(1);
  });

  it('refuses a start date that could pass before the offer expires', async () => {
    const s = await scenario();
    for (const startsOn of [utcDate(0), utcDate(6)]) {
      await expect(s.send({ ...terms, startsOn })).rejects.toMatchObject({
        ...reason('starts_before_expiry'),
        message: expect.stringContaining(utcDate(7)),
      });
    }
    expect(await s.state()).toMatchObject({ offers: [], events: [] });
    const short = await scenario();
    await expect(
      short.send({ ...terms, startsOn: utcDate(0), expiresInDays: 1 }),
    ).rejects.toMatchObject(reason('starts_before_expiry'));
    await short.send({ ...terms, startsOn: utcDate(1), expiresInDays: 1 });
    expect((await short.state()).offers).toMatchObject([{ startsOn: utcDate(1) }]);
  });

  it('refuses an ops user who is no longer active, and a blocked expert', async () => {
    const s = await scenario();
    await database.db.update(users).set({ status: 'suspended' }).where(eq(users.id, s.ops.id));
    await expect(s.send()).rejects.toMatchObject(reason('wrong_role'));
    await database.db.update(users).set({ status: 'active' }).where(eq(users.id, s.ops.id));
    await database.db
      .update(expertProfiles)
      .set({ poolStatus: 'blocked' })
      .where(eq(expertProfiles.userId, s.expert.id));
    await expect(s.send()).rejects.toMatchObject(reason('account_blocked'));
    expect((await s.state()).offers).toEqual([]);
  });

  it('refuses another offer after ops withdraws it, and withdrawing twice changes nothing', async () => {
    const s = await scenario();
    const { offerId } = await s.send();
    const withdraw = () => withdrawOffer(database.db, services, { opsId: s.ops.id, offerId });
    await withdraw();
    const once = await s.state();
    expect(once.status).toBe('offered');
    expect(once.events).toContainEqual({
      type: 'offer.withdrawn',
      payload: { applicationId: s.application.id, cause: 'ops' },
    });
    await withdraw();
    expect(await s.state()).toEqual(once);
    // The same request again is a replay: it returns the ended offer and changes nothing.
    expect(await s.send()).toEqual({ offerId });
    expect(await s.state()).toEqual(once);
    await expect(s.send({ ...terms, rateMinor: 12_000 })).rejects.toMatchObject(
      reason('offer_live'),
    );
    expect(await s.state()).toEqual(once);
  });
});

describe('offer defaults', () => {
  it.each([
    { min: 9_000, max: 9_000, amount: 9_000 },
    { min: 9_000, max: 12_000, amount: null },
    { min: null, max: 12_000, amount: null },
  ])('only sets the amount when the listing has one rate: $min to $max', async (pay) => {
    const s = await scenario();
    await database.db
      .update(jobs)
      .set({
        rateMinMinor: pay.min,
        rateMaxMinor: pay.max,
        rateCurrency: 'INR',
        rateUnit: 'case',
      })
      .where(eq(jobs.id, s.job.id));
    expect(await readOfferDefaults(database.db, s.application.id)).toEqual({
      pay: { currency: 'INR', rateUnit: 'case', minMinor: pay.min, maxMinor: pay.max },
      defaults: { currency: 'INR', rateUnit: 'case', rateMinor: pay.amount },
    });
  });

  it('is blank when the listing has no pay', async () => {
    const s = await scenario();
    expect(await readOfferDefaults(database.db, s.application.id)).toEqual({
      pay: null,
      defaults: null,
    });
    await expect(readOfferDefaults(database.db, newId())).rejects.toMatchObject(
      reason('not_found'),
    );
  });
});

describe('answering an offer', () => {
  it('gives an evergreen offer agreement text but no consent', async () => {
    const s = await scenario({ evergreen: true });
    const { offerId } = await s.send();
    const [shown] = await readMyOffers(database.db, projectAgreements, s.expert.id);
    expect(shown?.agreement).toEqual({
      text: agreedTermsText(agreed),
      agreementHash: hashOf(agreedTermsText(agreed)),
      requirementsRevision: null,
      tests: [],
    });
    const before = await s.state();
    await expect(
      s.respond(offerId, 'accept', null, database.db, hashOf('Other text')),
    ).rejects.toMatchObject(reason('stale_state'));
    expect(await s.state()).toEqual(before);

    await s.respond(offerId);
    const saved = await s.state();
    expect(saved.consents).toEqual([]);
    expect(saved.addenda).toMatchObject([
      {
        offerId,
        consentId: null,
        projectId: null,
        requirementsRevision: null,
        consentGeneration: null,
        termsText: shown?.agreement?.text,
      },
    ]);
    expect(saved.types).toEqual(['offer.accepted', 'offer.sent']);
  });

  it('saves exactly what the expert was shown, with the ordered tests', async () => {
    const s = await scenario({ test: true });
    const extra = await makeAssessment(database.db, s.ops.id);
    const ownId = s.made?.assessment.id ?? '';
    // In ID order. Different titles, so showing them in the wrong order would fail.
    const titles = new Map([
      [ownId, 'Own test'],
      [extra.assessment.id, 'Extra test'],
    ]);
    for (const [id, title] of titles) {
      await database.db.update(assessments).set({ title }).where(eq(assessments.id, id));
    }
    const expectedTests = [...titles.keys()]
      .sort()
      .map((id) => ({ id, title: titles.get(id) ?? '' }));
    await database.db.insert(projectTestRequirements).values({
      projectId: s.project.id,
      assessmentId: extra.assessment.id,
      createdBy: s.ops.id,
    });
    await s.setCounters({ requirementsRevision: 3, consentGeneration: 2 });
    const { offerId } = await s.send();
    const [shown] = await readMyOffers(database.db, projectAgreements, s.expert.id);
    const agreement = shown?.agreement;
    expect(agreement?.requirementsRevision).toBe(3);
    expect(agreement?.tests).toEqual(expectedTests);
    expect(agreement?.text).toContain(
      ['Required tests:', ...expectedTests.map(({ title }) => `- ${title}`)].join('\n'),
    );
    expect(agreement?.agreementHash).toBe(hashOf(agreement?.text ?? ''));

    const before = await s.state();
    await expect(s.respond(offerId, 'accept', 2)).rejects.toMatchObject(
      reason('requirement_changed'),
    );
    await expect(s.respond(offerId, 'accept', null)).rejects.toMatchObject(
      reason('requirement_changed'),
    );
    expect(await s.state()).toEqual(before);

    await s.respond(offerId, 'accept', 3);
    expect(await s.state()).toMatchObject({
      consents: [{ requirementsRevision: 3, consentGeneration: 2 }],
      addenda: [
        {
          termsText: agreement?.text,
          requirementsRevision: 3,
          consentGeneration: 2,
          testAssessmentIds: agreement?.tests.map(({ id }) => id),
        },
      ],
    });
  });

  it.each(['project name', 'test title', 'wording'] as const)(
    'refuses, and saves nothing, when the %s changed after the expert saw it',
    async (changed) => {
      const s = await scenario({ test: true });
      const { offerId } = await s.send();
      const change = async (to: string) => {
        if (changed === 'project name') {
          await database.db.update(projects).set({ name: to }).where(eq(projects.id, s.project.id));
        } else if (changed === 'test title') {
          const id = s.made?.assessment.id ?? '';
          await database.db.update(assessments).set({ title: to }).where(eq(assessments.id, id));
        } else {
          // What the expert saw before a release changed the wording.
          vi.mocked(agreedTermsText).mockReturnValueOnce(to);
        }
      };
      if (changed === 'wording') await change('Earlier wording');
      const shownHash = await s.shownOfferHash(offerId);
      if (changed !== 'wording') await change('New name');
      const before = await s.state();
      // The requirements revision is still the same, so only the hash can catch this.
      await expect(s.respond(offerId, 'accept', 1, database.db, shownHash)).rejects.toMatchObject(
        reason('stale_state'),
      );
      expect(await s.state()).toEqual(before);

      const [shown] = await readMyOffers(database.db, projectAgreements, s.expert.id);
      expect(shown?.agreement?.requirementsRevision).toBe(1);
      await s.respond(offerId);
      expect((await s.state()).addenda).toMatchObject([{ termsText: shown?.agreement?.text }]);

      // Agreeing again follows the same rule.
      const [consent] = (await s.state()).consents;
      const consentId = consent?.id ?? '';
      await withdrawConsent(database.db, { expertId: s.expert.id, consentId });
      if (changed === 'wording') await change('Earlier wording again');
      const oldHash = await s.shownConsentHash(consentId);
      if (changed !== 'wording') await change('Newest name');
      const withdrawn = await s.state();
      await expect(s.reconfirm(consentId, 1, database.db, oldHash)).rejects.toMatchObject(
        reason('stale_state'),
      );
      expect(await s.state()).toEqual(withdrawn);

      const [again] = await readMyConsents(database.db, s.expert.id);
      expect(again?.agreeAgain?.agreementHash).toBe(hashOf(again?.agreeAgain?.text ?? ''));
      const renewed = await s.reconfirm(consentId);
      const saved = await s.state();
      expect(saved.addenda.find((row) => row.consentId === renewed.consentId)?.termsText).toBe(
        again?.agreeAgain?.text,
      );
      // Even a usable agreement is only returned for the text the expert saw.
      await expect(s.reconfirm(renewed.consentId, 1, database.db, oldHash)).rejects.toMatchObject(
        reason('stale_state'),
      );
      expect(await s.state()).toEqual(saved);
    },
  );

  it('never shows experts a cancelled draft, and lets ops withdraw one without an event', async () => {
    const s = await scenario();
    const draftId = await s.insertDraft();
    await expect(s.send()).rejects.toMatchObject(reason('offer_live'));
    const withdraw = () =>
      withdrawOffer(database.db, services, { opsId: s.ops.id, offerId: draftId });
    expect(await withdraw()).toEqual({ status: 'withdrawn' });
    const withdrawn = await s.state();
    expect(withdrawn).toMatchObject({
      status: 'passed',
      offers: [{ id: draftId, status: 'withdrawn', sentAt: null }],
      events: [],
    });
    expect(await withdraw()).toEqual({ status: 'withdrawn' });
    expect(await s.state()).toEqual(withdrawn);

    expect(await readMyOffers(database.db, projectAgreements, s.expert.id)).toEqual([]);
    for (const response of ['accept', 'decline'] as const) {
      await expect(s.respond(draftId, response)).rejects.toMatchObject(reason('not_found'));
    }
    await expect(expireOfferIfDue(database.db, services, draftId)).rejects.toMatchObject(
      reason('not_found'),
    );
    await expect(s.send()).rejects.toMatchObject(reason('offer_live'));
    const after = await s.state();
    expect(after).toEqual(withdrawn);
    expect(after.types).not.toContain('offer.sent');
  });

  it('does nothing when the same answer is repeated, and refuses a different one', async () => {
    const s = await scenario();
    const { offerId } = await s.accepted();
    const saved = await s.state();
    expect(await s.respond(offerId)).toEqual({ status: 'accepted' });
    await expect(s.respond(offerId, 'decline')).rejects.toMatchObject(reason('stale_state'));
    expect(await s.state()).toEqual(saved);
  });

  it('declines the application with the first offer', async () => {
    const s = await scenario();
    const { offerId } = await s.send();
    expect(await s.respond(offerId, 'decline')).toEqual({ status: 'declined' });
    const saved = await s.state();
    expect(saved).toMatchObject({ status: 'declined', consents: [], addenda: [] });
    expect(saved.types).toEqual(['application.declined', 'offer.declined', 'offer.sent']);
    expect(await s.respond(offerId, 'decline')).toEqual({ status: 'declined' });
    expect(await s.state()).toEqual(saved);
  });

  it('saves expiry before refusing, and keeps the application offered', async () => {
    const s = await scenario();
    const offerId = await s.insertDue();
    const [shown] = await readMyOffers(database.db, projectAgreements, s.expert.id);
    expect(shown).toMatchObject({ status: 'expired', agreement: null });
    await expect(s.respond(offerId)).rejects.toMatchObject(reason('offer_expired'));
    const saved = await s.state();
    expect(saved).toMatchObject({
      status: 'offered',
      offers: [{ status: 'expired' }],
      consents: [],
      addenda: [],
    });
    expect(saved.types).toEqual(['offer.expired']);
    await expect(s.respond(offerId)).rejects.toMatchObject(reason('offer_expired'));
    expect(await s.state()).toEqual(saved);
    await expect(s.send()).rejects.toMatchObject(reason('offer_live'));
    expect(await s.state()).toEqual(saved);
  });

  it('refuses a start date that has passed since the offer was sent', async () => {
    const s = await scenario();
    const offerId = await s.insertSent({ startsOn: utcDate(-1) });
    const before = await s.state();
    await expect(s.respond(offerId)).rejects.toMatchObject(reason('stale_state'));
    expect(await s.state()).toEqual(before);
  });

  it("hides another expert's offers and consents", async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    const other = await insertUser(database.db, 'expert');
    const before = await s.state();
    const notFound = reason('not_found');
    await expect(
      respondToOffer(database.db, services, {
        expertId: other.id,
        offerId,
        response: 'accept',
        requirementsRevision: 1,
        agreementHash: hashOf(before.addenda[0]?.termsText ?? ''),
      }),
    ).rejects.toMatchObject(notFound);
    await expect(
      withdrawConsent(database.db, { expertId: other.id, consentId }),
    ).rejects.toMatchObject(notFound);
    await expect(
      reconfirmConsent(database.db, applicationLifecycle, {
        expertId: other.id,
        consentId,
        requirementsRevision: 1,
        agreementHash: hashOf(before.addenda[0]?.termsText ?? ''),
      }),
    ).rejects.toMatchObject(notFound);
    expect(await readMyOffers(database.db, projectAgreements, other.id)).toEqual([]);
    expect(await readMyConsents(database.db, other.id)).toEqual([]);
    expect(await s.state()).toEqual(before);
  });

  it('calls the changed-terms slot with the new terms, in the same transaction', async () => {
    const s = await scenario();
    const { offerId } = await s.send();
    const failed = new Error('The contract could not be cancelled');
    const termsChanged = vi.fn<OfferServices['termsChanged']>(async (tx, { expertId }) => {
      expect(await offerActions.readCurrentOfferTerms(tx, expertId)).toEqual([
        { offerId, terms: agreed },
      ]);
      throw failed;
    });
    const before = await s.state();
    const agreementHash = await s.shownOfferHash(offerId);
    await expect(
      respondToOffer(
        database.db,
        { ...services, termsChanged },
        {
          expertId: s.expert.id,
          offerId,
          response: 'accept',
          requirementsRevision: 1,
          agreementHash,
        },
      ),
    ).rejects.toBe(failed);
    expect(termsChanged).toHaveBeenCalledOnce();
    expect(await s.state()).toEqual(before);
  });

  it('updates another application in onboarding', async () => {
    const s = await scenario();
    const other = await s.attemptOtherTest('onboarding', 'project_test');
    await other.correct();
    expect(await other.readStep()).toMatchObject({ status: 'locked' });
    await s.accepted();
    expect(await other.readStep()).toMatchObject({
      status: 'passed',
      score: 90,
      resultAttemptId: other.attemptId,
    });
  });
});

describe('consent', () => {
  it('is withdrawn once, and can then be given again as a new row', async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    const withdraw = () => withdrawConsent(database.db, { expertId: s.expert.id, consentId });
    await withdraw();
    const withdrawn = await s.state();
    expect(withdrawn.consents).toMatchObject([{ id: consentId, status: 'withdrawn' }]);
    expect(withdrawn.types.filter((type) => type === 'project_consent.withdrawn')).toHaveLength(1);
    await withdraw();
    expect(await s.state()).toEqual(withdrawn);

    const [shown] = await readMyConsents(database.db, s.expert.id);
    expect(shown).toMatchObject({ id: consentId, usable: false });
    const renewed = await s.reconfirm(consentId);
    expect(renewed.consentId).not.toBe(consentId);
    const saved = await s.state();
    expect(saved.consents).toMatchObject([
      { id: consentId, status: 'withdrawn' },
      { id: renewed.consentId, status: 'active', offerId, ...agreed },
    ]);
    expect(saved.addenda.map((row) => row.consentId)).toEqual([consentId, renewed.consentId]);
    expect(saved.addenda[1]?.termsText).toBe(shown?.agreeAgain?.text);
    expect(saved.events).toContainEqual({
      type: 'project_consent.given',
      payload: { projectId: s.project.id, source: 'offer', sourceId: offerId, renewed: true },
    });
    // A usable agreement is returned as it is.
    expect(await s.reconfirm(renewed.consentId)).toEqual(renewed);
    expect(await s.reconfirm(consentId)).toEqual(renewed);
    expect(await s.state()).toEqual(saved);
  });

  it.each([
    { changed: { consentGeneration: 2 }, revision: 1 },
    { changed: { requirementsRevision: 2 }, revision: 2 },
  ])('expires a row made unusable by $changed when they agree again', async (change) => {
    const s = await scenario();
    const { consentId } = await s.accepted();
    await s.setCounters(change.changed);
    // Changing the project does not change the row.
    expect((await s.state()).consents).toMatchObject([{ status: 'active' }]);
    expect(await readMyConsents(database.db, s.expert.id)).toMatchObject([
      { id: consentId, usable: false, agreeAgain: { requirementsRevision: change.revision } },
    ]);
    const renewed = await s.reconfirm(consentId, change.revision);
    const saved = await s.state();
    expect(saved.consents).toMatchObject([
      { id: consentId, status: 'expired' },
      { id: renewed.consentId, status: 'active', ...change.changed },
    ]);
    expect(saved.types.filter((type) => type === 'project_consent.expired')).toHaveLength(1);
  });

  it('saves the expiry of due consent even when agreeing again is refused', async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    // Consent dates are frozen, so add a due one after the first one ends.
    await withdrawConsent(database.db, { expertId: s.expert.id, consentId });
    const dueId = await s.insertDueConsent(offerId);
    // It is older than the withdrawn one, so it cannot be renewed.
    await expect(s.reconfirm(dueId)).rejects.toMatchObject(reason('stale_state'));
    const saved = await s.state();
    expect(saved.consents.find(({ id }) => id === dueId)).toMatchObject({ status: 'expired' });
    expect(saved.types.filter((type) => type === 'project_consent.expired')).toHaveLength(1);
    await expect(
      withdrawConsent(database.db, { expertId: s.expert.id, consentId: dueId }),
    ).rejects.toMatchObject(reason('stale_state'));
    expect(await s.state()).toEqual(saved);
  });

  it.each(['used', 'cancelled'] as const)('cannot be given again after it is %s', async (end) => {
    const s = await scenario();
    const { consentId } = await s.accepted();
    await database.db
      .update(projectConsents)
      .set({ status: end, endedAt: new Date() })
      .where(eq(projectConsents.id, consentId));
    const before = await s.state();
    await expect(s.reconfirm(consentId)).rejects.toMatchObject(reason('stale_state'));
    await expect(
      withdrawConsent(database.db, { expertId: s.expert.id, consentId }),
    ).rejects.toMatchObject(reason('stale_state'));
    expect(await readMyConsents(database.db, s.expert.id)).toMatchObject([{ agreeAgain: null }]);
    expect(await s.state()).toEqual(before);
  });

  it('needs an active project and the test list the expert saw', async () => {
    const s = await scenario();
    const { consentId } = await s.accepted();
    await s.setCounters({ requirementsRevision: 2 });
    const before = await s.state();
    await expect(s.reconfirm(consentId, 1)).rejects.toMatchObject(reason('requirement_changed'));
    await database.db
      .update(projects)
      .set({ status: 'paused' })
      .where(eq(projects.id, s.project.id));
    await expect(s.reconfirm(consentId, 2)).rejects.toMatchObject(reason('project_not_active'));
    expect(await s.state()).toEqual(before);
  });

  it('advances the onboarding application when the expert agrees again', async () => {
    const s = await scenario();
    const { consentId } = await s.accepted();
    await withdrawConsent(database.db, { expertId: s.expert.id, consentId });
    const advance = vi.fn(applicationLifecycle.advance);
    const agreementHash = await s.shownConsentHash(consentId);
    await reconfirmConsent(
      database.db,
      { ...applicationLifecycle, advance },
      { expertId: s.expert.id, consentId, requirementsRevision: 1, agreementHash },
    );
    expect(advance.mock.calls.map(([, input]) => input)).toEqual([
      {
        expertId: s.expert.id,
        applicationId: s.application.id,
        clock: expect.stringMatching(/\.\d{6}Z$/) as string,
      },
    ]);
  });
});

describe('two applications for the same project', () => {
  it('never silently replaces unexpired consent from the other application', async () => {
    const s = await scenario();
    const { consentId } = await s.accepted();
    const other = await s.offerOnOtherJob();
    const before = await s.state();
    const conflict = {
      reason: 'stale_state',
      message: "You've already agreed to terms for this project. Withdraw that agreement first.",
    };
    await expect(s.respond(other.offerId)).rejects.toMatchObject(conflict);
    expect(await s.state()).toEqual(before);
    expect(await other.read()).toEqual({ offer: 'sent', application: 'offered' });

    // A change to the project makes it unusable, but it still has not expired.
    await s.setCounters({ consentGeneration: 2 });
    await expect(s.respond(other.offerId)).rejects.toMatchObject(conflict);
    expect(await s.state()).toEqual(before);

    await withdrawConsent(database.db, { expertId: s.expert.id, consentId });
    await s.respond(other.offerId);
    expect((await s.state()).consents).toMatchObject([
      { id: consentId, status: 'withdrawn' },
      { offerId: other.offerId, status: 'active', rateMinor: 20_000 },
    ]);
    expect(await other.read()).toEqual({ offer: 'accepted', application: 'onboarding' });
    // The first application's terms cannot replace the second's either.
    expect(
      (await readMyConsents(database.db, s.expert.id)).find(({ id }) => id === consentId),
    ).toMatchObject({ agreeAgain: null });
    await expect(s.reconfirm(consentId)).rejects.toMatchObject(conflict);
  });

  it('expires due consent from the other application, then continues', async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    await withdrawConsent(database.db, { expertId: s.expert.id, consentId });
    const dueId = await s.insertDueConsent(offerId);
    const other = await s.offerOnOtherJob();
    await s.respond(other.offerId);
    const saved = await s.state();
    expect(saved.consents.find(({ id }) => id === dueId)).toMatchObject({ status: 'expired' });
    expect(saved.consents.filter(({ status }) => status === 'active')).toMatchObject([
      { offerId: other.offerId, rateMinor: 20_000 },
    ]);
    expect(saved.types.filter((type) => type === 'project_consent.expired')).toHaveLength(1);
  });
});

describe('replacing terms', () => {
  it.each(['onboarding', 'ready'] as const)(
    'keeps the history of an offer on an application that is %s',
    async (status) => {
      const s = await scenario();
      const { offerId, consentId } = await s.accepted();
      await s.setStatus(status);
      const before = await s.state();
      const { offerId: nextId } = await s.replace(offerId, consentId);
      const replaced = await s.state();
      expect(replaced.status).toBe(status);
      expect(replaced.links).toEqual([{ old: offerId, next: nextId }]);
      expect(replaced.offers.find(({ id }) => id === offerId)).toMatchObject({
        status: 'withdrawn',
        respondedAt: before.offers[0]?.respondedAt,
        rateMinor: 11_000,
      });
      expect(replaced.offers.find(({ id }) => id === nextId)).toMatchObject({
        status: 'sent',
        rateMinor: 12_000,
      });
      expect(replaced.consents).toMatchObject([{ id: consentId, status: 'cancelled' }]);
      expect(replaced.addenda).toEqual(before.addenda);
      expect(replaced.events).toContainEqual({
        type: 'offer.withdrawn',
        payload: { applicationId: s.application.id, cause: 'terms_changed' },
      });
      expect(replaced.events).toContainEqual({
        type: 'project_consent.cancelled',
        payload: { projectId: s.project.id, cause: 'terms_changed' },
      });
      await expect(s.reconfirm(consentId)).rejects.toMatchObject(reason('stale_state'));

      await s.respond(nextId);
      const saved = await s.state();
      expect(saved.status).toBe(status);
      expect(saved.consents).toMatchObject([
        { id: consentId, status: 'cancelled' },
        { offerId: nextId, status: 'active', rateMinor: 12_000 },
      ]);
      expect(saved.addenda).toHaveLength(2);
    },
  );

  it.each(['onboarding', 'ready'] as const)(
    'leaves a %s application alone when a replacement is declined or expires',
    async (status) => {
      const s = await scenario();
      const { offerId, consentId } = await s.accepted();
      await s.setStatus(status);
      const readApplication = async () => {
        const [saved] = await database.db
          .select()
          .from(applications)
          .where(eq(applications.id, s.application.id));
        return saved;
      };
      const before = await readApplication();
      const second = await s.replace(offerId, consentId);
      await expect(s.replace(second.offerId, null)).rejects.toMatchObject(reason('offer_live'));
      const change = vi.fn(applicationLifecycle.change);
      await respondToOffer(
        database.db,
        { ...services, lifecycle: { ...applicationLifecycle, change } },
        {
          expertId: s.expert.id,
          offerId: second.offerId,
          response: 'decline',
          requirementsRevision: 1,
        },
      );
      expect(change).not.toHaveBeenCalled();
      expect(await readApplication()).toEqual(before);

      const dueId = await s.insertDue(second.offerId);
      expect(await expireOfferIfDue(database.db, services, dueId)).toBe(true);
      const expired = await s.state();
      expect(expired.offers.find(({ id }) => id === dueId)).toMatchObject({ status: 'expired' });
      expect(expired.types.filter((type) => type === 'offer.expired')).toHaveLength(1);
      expect(await expireOfferIfDue(database.db, services, dueId)).toBe(false);
      await expect(s.respond(dueId, 'decline')).rejects.toMatchObject(reason('offer_expired'));
      expect(await s.state()).toEqual(expired);
      expect(await readApplication()).toEqual(before);
      const third = await s.replace(dueId, null);
      const sent = await s.state();
      expect(sent.links).toHaveLength(3);
      expect(sent.types).not.toContain('application.declined');
      await s.respond(third.offerId);
      expect(await readApplication()).toEqual(before);
    },
  );

  it('keeps used consent, and checks the expected consent', async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    const before = await s.state();
    await expect(s.replace(offerId, null)).rejects.toMatchObject(reason('stale_state'));
    await expect(s.replace(newId(), consentId)).rejects.toMatchObject(reason('stale_state'));
    expect(await s.state()).toEqual(before);

    await database.db
      .update(projectConsents)
      .set({ status: 'used', endedAt: new Date() })
      .where(eq(projectConsents.id, consentId));
    await s.setStatus('ready');
    await s.replace(offerId, null);
    expect((await s.state()).consents).toMatchObject([{ id: consentId, status: 'used' }]);
  });

  it('saves text first for an offer accepted before agreement text existed', async () => {
    const s = await scenario({ status: 'onboarding' });
    // A JavaScript date would lose the last three digits.
    const exact = '2026-11-20T10:00:00.123456Z';
    const offerId = await s.insertAccepted(s.project.id, sql`${exact}::timestamptz`);
    await s.replace(offerId, null);
    expect((await s.state()).addenda).toMatchObject([
      { offerId, consentId: null, projectId: null, termsText: agreedTermsText(agreed) },
    ]);
    const [saved] = await database.db
      .select({
        acceptedAt: assessmentTimestampText(agreementAddenda.acceptedAt),
        respondedAt: assessmentTimestampText(offers.respondedAt),
      })
      .from(agreementAddenda)
      .innerJoin(offers, eq(offers.id, agreementAddenda.offerId))
      .where(eq(agreementAddenda.offerId, offerId));
    expect(saved).toEqual({ acceptedAt: exact, respondedAt: exact });
  });

  it('refuses to replace an offer that has consent but no text', async () => {
    const s = await scenario({ status: 'onboarding' });
    const offerId = await s.insertAccepted(s.project.id);
    const consentId = await s.insertConsent(
      { offerId },
      new Date(Date.now() + DAY_MS).toISOString(),
    );
    const before = await s.state();
    const missingText = {
      reason: 'stale_state',
      message: 'The text the expert agreed to is missing, so these terms cannot be replaced.',
    };
    await expect(s.replace(offerId, consentId)).rejects.toMatchObject(missingText);
    expect(await s.state()).toEqual(before);

    // A consent that is due still expires, even though replacing is refused.
    const due = await scenario({ status: 'onboarding' });
    const dueOfferId = await due.insertAccepted(due.project.id);
    const dueId = await due.insertDueConsent(dueOfferId);
    await expect(due.replace(dueOfferId, null)).rejects.toMatchObject(missingText);
    expect(await due.state()).toMatchObject({
      offers: [{ id: dueOfferId, status: 'accepted' }],
      consents: [{ id: dueId, status: 'expired' }],
      addenda: [],
      types: ['project_consent.expired'],
    });
  });

  it.each(['another project', 'no project'] as const)(
    'refuses to replace an offer for %s, because it does not match the job',
    async (kind) => {
      const s = await scenario({ status: 'onboarding' });
      const other = await makeProject(database.db, s.ops.id);
      const offerId = await s.insertAccepted(kind === 'no project' ? null : other.id);
      const before = await s.state();
      await expect(s.replace(offerId, null)).rejects.toMatchObject({
        reason: 'stale_state',
        message: "This offer's project does not match the job, so its terms cannot be replaced.",
      });
      expect(await s.state()).toEqual(before);
    },
  );

  it('refuses to send new terms while there is a draft, until ops withdraws it', async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    const second = await s.replace(offerId, consentId);
    await s.respond(second.offerId, 'decline');
    const draftId = await s.insertDraft();
    const before = await s.state();
    await expect(s.replace(second.offerId, null)).rejects.toMatchObject(reason('offer_live'));
    expect(await s.state()).toEqual(before);
    await withdrawOffer(database.db, services, { opsId: s.ops.id, offerId: draftId });
    await s.replace(second.offerId, null);
  });

  it('calls the changed-terms slot once the old terms are gone, in the same transaction', async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    const failed = new Error('The contract could not be cancelled');
    const termsChanged = vi.fn<OfferServices['termsChanged']>(async (tx, input) => {
      expect(input).toEqual({
        expertId: s.expert.id,
        actor: { id: s.ops.id, role: 'ops' },
      });
      expect(await offerActions.readCurrentOfferTerms(tx, input.expertId)).toEqual([]);
      throw failed;
    });
    const before = await s.state();
    await expect(
      replaceOffer(
        database.db,
        { ...services, termsChanged },
        {
          opsId: s.ops.id,
          applicationId: s.application.id,
          expectedOfferId: offerId,
          expectedConsentId: consentId,
          terms,
        },
      ),
    ).rejects.toBe(failed);
    expect(termsChanged).toHaveBeenCalledOnce();
    expect(await s.state()).toEqual(before);
  });

  it('updates another application in onboarding', async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    const other = await s.attemptOtherTest('onboarding', 'project_test');
    await other.correct();
    await s.replace(offerId, consentId);
    expect(await other.readStep()).toMatchObject({
      status: 'passed',
      score: 90,
      resultAttemptId: other.attemptId,
    });
  });

  it('keeps the old offer usable if saving the new one fails', async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    // This file has its own database, so the trigger can stay.
    await database.db.execute(sql`
      CREATE FUNCTION public.fail_marked_offer() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'forced failure';
      END $$
    `);
    await database.db.execute(sql`
      CREATE TRIGGER fail_marked_offer BEFORE INSERT ON public.offers
      FOR EACH ROW WHEN (NEW.message = 'force a failure')
      EXECUTE FUNCTION public.fail_marked_offer()
    `);
    const before = await s.state();
    await expect(
      s.replace(offerId, consentId, { ...terms, message: 'force a failure' }),
    ).rejects.toThrow();
    expect(await s.state()).toEqual(before);
    expect(await readMyConsents(database.db, s.expert.id)).toMatchObject([
      { id: consentId, usable: true },
    ]);
    expect(await offerActions.readCurrentOfferTerms(database.db, s.expert.id)).toEqual([
      { offerId, terms: agreed },
    ]);
  });
});

describe('becoming ready needs terms accepted on the same application', () => {
  it('keeps a replaced evergreen application in onboarding until the new offer is accepted', async () => {
    const s = await scenario({ evergreen: true });
    const own = await s.insertIdentityStep();
    const { offerId } = await s.send();
    await s.respond(offerId);
    expect((await s.state()).status).toBe('onboarding');
    const { offerId: nextId } = await s.replace(offerId, null);

    // Everything else is now done, and accepting terms for another application
    // on a project advances this one too.
    await s.finishProof();
    const other = await s.offerOnOtherJob();
    await s.respond(other.offerId, 'accept', 1);
    expect(await own.readStep()).toMatchObject({ status: 'passed' });
    expect(await s.state()).toMatchObject({
      status: 'onboarding',
      consents: [{ offerId: other.offerId, status: 'active' }],
    });
    expect((await other.read()).offer).toBe('accepted');

    await s.respond(nextId);
    expect((await s.state()).status).toBe('ready');
  });

  it("never uses another application's consent for the same project", async () => {
    const s = await scenario();
    const own = await s.insertIdentityStep();
    const { offerId, consentId } = await s.accepted();
    const { offerId: nextId } = await s.replace(offerId, consentId);
    await s.finishProof();

    const other = await s.offerOnOtherJob();
    await s.respond(other.offerId);
    expect(await own.readStep()).toMatchObject({ status: 'passed' });
    expect((await s.state()).status).toBe('onboarding');

    const [, consent] = (await s.state()).consents;
    expect(consent).toMatchObject({ offerId: other.offerId, status: 'active' });
    await withdrawConsent(database.db, {
      expertId: s.expert.id,
      consentId: consent?.id ?? '',
    });
    await s.respond(nextId);
    expect((await s.state()).status).toBe('ready');
  });
});

describe('closing an application', () => {
  it('cancels open offers and unused consent once, and keeps accepted offers', async () => {
    const silent = await scenario();
    await silent.accepted();
    const { types } = await silent.state();
    await silent.close(false);
    expect(await silent.state()).toMatchObject({ consents: [{ status: 'cancelled' }], types });

    const open = await scenario();
    await open.send();
    await open.close();
    const closed = await open.state();
    expect(closed.offers).toMatchObject([{ status: 'withdrawn' }]);
    await open.close();
    expect(await open.state()).toEqual(closed);

    const answered = await scenario();
    await answered.accepted();
    await answered.close();
    const ended = await answered.state();
    expect(ended).toMatchObject({
      offers: [{ status: 'accepted' }],
      consents: [{ status: 'cancelled' }],
    });
    expect(ended.events).toContainEqual({
      type: 'project_consent.cancelled',
      payload: { projectId: answered.project.id, cause: 'application_closed' },
    });
    await answered.close();
    expect(await answered.state()).toEqual(ended);
  });

  it('withdraws a draft without an event', async () => {
    const s = await scenario();
    await s.insertDraft();
    await s.close();
    const closed = await s.state();
    expect(closed).toMatchObject({ offers: [{ status: 'withdrawn', sentAt: null }], events: [] });
    expect(await readMyOffers(database.db, projectAgreements, s.expert.id)).toEqual([]);
    await s.close();
    expect(await s.state()).toEqual(closed);
  });

  it.each([true, false])('expires due consent, with events: %s', async (recordEvents) => {
    const s = await scenario({ status: 'onboarding' });
    const offerId = await s.insertAccepted(s.project.id);
    const dueId = await s.insertDueConsent(offerId);
    await s.close(recordEvents);
    const closed = await s.state();
    expect(closed.consents).toMatchObject([{ id: dueId, status: 'expired' }]);
    expect(closed.events).toEqual(
      recordEvents
        ? [{ type: 'project_consent.expired', payload: { projectId: s.project.id } }]
        : [],
    );
    await s.close(recordEvents);
    expect(await s.state()).toEqual(closed);
  });

  it('only returns accepted terms on current applications, in offer ID order', async () => {
    const s = await scenario();
    const { offerId } = await s.accepted();
    const job = await makeJob(database.db, s.ops.id);
    const second = await makeApplication(database.db, s.expert.id, job.id);
    await database.db
      .update(applications)
      .set({ status: 'staffed', submittedAt: new Date() })
      .where(eq(applications.id, second.id));
    const [secondOffer] = await database.db
      .insert(offers)
      .values({
        ...agreed,
        currency: 'INR',
        applicationId: second.id,
        status: 'accepted',
        sentAt: new Date(),
        respondedAt: new Date(),
        createdBy: s.ops.id,
      })
      .returning({ id: offers.id });
    const read = () => offerActions.readCurrentOfferTerms(database.db, s.expert.id);
    expect(await read()).toEqual(
      [
        { offerId, terms: agreed },
        { offerId: secondOffer?.id ?? '', terms: { ...agreed, currency: 'INR' } },
      ].sort((a, b) => (a.offerId < b.offerId ? -1 : 1)),
    );
    await database.db
      .update(applications)
      .set({ status: 'withdrawn', withdrawnAt: new Date() })
      .where(eq(applications.id, s.application.id));
    expect((await read()).map((row) => row.offerId)).toEqual([secondOffer?.id]);
  });
});

describe('saving an expiry before refusing', () => {
  it.each(['send', 'withdraw', 'accept', 'decline'] as const)(
    'saves a due offer as expired: %s',
    async (action) => {
      const s = await scenario();
      const offerId = await s.insertDue();
      const run = () => {
        if (action === 'send') return s.send();
        if (action === 'withdraw') {
          return withdrawOffer(database.db, services, { opsId: s.ops.id, offerId });
        }
        return s.respond(offerId, action);
      };
      await expect(run()).rejects.toMatchObject(reason('offer_expired'));
      expect(await s.state()).toMatchObject({
        status: 'offered',
        offers: [{ id: offerId, status: 'expired' }],
        consents: [],
        addenda: [],
        types: ['offer.expired'],
      });
    },
  );

  it('saves a due replacement as expired when ops sends new terms', async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    const second = await s.replace(offerId, consentId);
    await s.respond(second.offerId, 'decline');
    const dueId = await s.insertDue(second.offerId);
    await expect(s.replace(dueId, null)).rejects.toMatchObject(reason('offer_expired'));
    const saved = await s.state();
    expect(saved.offers.find(({ id }) => id === dueId)).toMatchObject({ status: 'expired' });
    expect(saved.types.filter((type) => type === 'offer.expired')).toHaveLength(1);
    expect(saved.offers).toHaveLength(3);
  });

  it('saves due consent as expired when ops expected it to be active', async () => {
    const s = await scenario({ status: 'onboarding' });
    const offerId = await s.insertAccepted(s.project.id);
    const dueId = await s.insertDueConsent(offerId);
    await expect(s.replace(offerId, dueId)).rejects.toMatchObject(reason('stale_state'));
    expect(await s.state()).toMatchObject({
      offers: [{ id: offerId, status: 'accepted' }],
      consents: [{ id: dueId, status: 'expired' }],
      addenda: [],
      types: ['project_consent.expired'],
    });
  });

  it('saves due consent as expired when the expert withdraws it', async () => {
    const s = await scenario({ status: 'onboarding' });
    const dueId = await s.insertDueConsent(await s.insertAccepted(s.project.id));
    await expect(
      withdrawConsent(database.db, { expertId: s.expert.id, consentId: dueId }),
    ).rejects.toMatchObject({
      reason: 'stale_state',
      message: 'This agreement has already expired.',
    });
    expect(await s.state()).toMatchObject({
      consents: [{ id: dueId, status: 'expired' }],
      types: ['project_consent.expired'],
    });
  });

  it('saves due consent as expired when the text the expert saw has changed', async () => {
    const s = await scenario({ status: 'onboarding' });
    const dueId = await s.insertDueConsent(await s.insertAccepted(s.project.id));
    await expect(s.reconfirm(dueId, 1, database.db, hashOf('Other text'))).rejects.toMatchObject(
      reason('stale_state'),
    );
    expect(await s.state()).toMatchObject({
      consents: [{ id: dueId, status: 'expired' }],
      addenda: [],
      types: ['project_consent.expired'],
    });
  });
});

describe('the exact moment of expiry', () => {
  afterEach(() => {
    vi.mocked(readDecisionClock).mockReset();
  });

  const second = new Date(Date.now() + DAY_MS).toISOString().slice(0, 19);
  const DEADLINE = `${second}.123456Z`;
  // All three are the same millisecond, so a JavaScript date could not tell them apart.
  const moments = [
    { when: 'one microsecond before', clock: `${second}.123455Z`, due: false },
    { when: 'exactly at', clock: DEADLINE, due: true },
    { when: 'one microsecond after', clock: `${second}.123457Z`, due: true },
  ];

  /** Sets the time, runs the work, and checks that it read the clock only once. */
  async function at<T>(clock: string, work: () => Promise<T>): Promise<T> {
    vi.mocked(readDecisionClock).mockReset().mockResolvedValue(clock);
    const result = await work();
    expect(readDecisionClock).toHaveBeenCalledOnce();
    return result;
  }

  it.each(moments)('of an offer, $when the deadline', async ({ clock, due }) => {
    const insert = async () => {
      const s = await scenario();
      return { s, offerId: await s.insertSent({ expiresAt: sql`${DEADLINE}::timestamptz` }) };
    };
    const status = async (s: Awaited<ReturnType<typeof scenario>>) =>
      only((await s.state()).offers).status;

    const shown = await insert();
    const [offer] = await at(clock, () =>
      readMyOffers(database.db, projectAgreements, shown.s.expert.id),
    );
    expect(offer?.status).toBe(due ? 'expired' : 'sent');
    expect(offer?.agreement === null).toBe(due);

    const accepted = await insert();
    // Read it first, so only accepting reads the clock.
    const shownHash = await accepted.s.shownOfferHash(accepted.offerId);
    const accept = () =>
      outcomeOf(accepted.s.respond(accepted.offerId, 'accept', 1, database.db, shownHash));
    expect(await at(clock, accept)).toBe(due ? 'offer_expired' : 'done');
    expect(await status(accepted.s)).toBe(due ? 'expired' : 'accepted');

    const swept = await insert();
    expect(await at(clock, () => expireOfferIfDue(database.db, services, swept.offerId))).toBe(due);
    expect(await status(swept.s)).toBe(due ? 'expired' : 'sent');

    const closed = await insert();
    await at(clock, () => closed.s.close());
    expect(await status(closed.s)).toBe(due ? 'expired' : 'withdrawn');
  });

  it.each(moments)('of consent, $when the deadline', async ({ clock, due }) => {
    const insert = async () => {
      const s = await scenario({ status: 'onboarding' });
      const offerId = await s.insertAccepted(s.project.id);
      return { s, offerId, consentId: await s.insertConsent({ offerId }, DEADLINE) };
    };
    const status = async (s: Awaited<ReturnType<typeof scenario>>) =>
      only((await s.state()).consents).status;

    const shown = await insert();
    const [consent] = await at(clock, () => readMyConsents(database.db, shown.s.expert.id));
    expect(consent?.status).toBe(due ? 'expired' : 'active');

    const withdrawn = await insert();
    const withdraw = () =>
      withdrawConsent(database.db, {
        expertId: withdrawn.s.expert.id,
        consentId: withdrawn.consentId,
      });
    expect(await at(clock, () => outcomeOf(withdraw()))).toBe(due ? 'stale_state' : 'done');
    expect(await status(withdrawn.s)).toBe(due ? 'expired' : 'withdrawn');

    const closed = await insert();
    await at(clock, () => closed.s.close());
    expect(await status(closed.s)).toBe(due ? 'expired' : 'cancelled');

    // Ops expects no consent, so this is only allowed once it has expired. Both
    // refusals come before anything else is saved.
    const replaced = await insert();
    const replace = () => outcomeOf(replaced.s.replace(replaced.offerId, null));
    expect(await at(clock, replace)).toBe('stale_state');
    expect(await status(replaced.s)).toBe(due ? 'expired' : 'active');

    // Agreeing to another offer only ends consent that has expired.
    const other = await insert();
    vi.mocked(readDecisionClock).mockReset();
    const { offerId } = await other.s.offerOnOtherJob();
    const shownHash = await other.s.shownOfferHash(offerId);
    const accept = () => outcomeOf(other.s.respond(offerId, 'accept', 1, database.db, shownHash));
    expect(await at(clock, accept)).toBe(due ? 'done' : 'stale_state');
    const { consents } = await other.s.state();
    expect(consents.find(({ id }) => id === other.consentId)?.status).toBe(
      due ? 'expired' : 'active',
    );
  });
});

describe('procedures', () => {
  const testRouter = router({
    ...createOfferProcedures(() => services),
    ...createConsentProcedures((ctx) => ctx.seams.applicationLifecycle),
  });

  function callerFor(user: Context['user']) {
    const { deps } = createTestApp(database.db);
    return createCallerFactory(testRouter)({
      ...deps,
      user,
      requestId: newId(),
      site: user?.role ?? 'expert',
      wrongSite: false,
      http: { ip: '127.0.0.1', userAgent: null, token: null, setToken: () => undefined },
    });
  }

  it('checks the role on every route', async () => {
    const s = await scenario();
    const id = newId();
    const opsRoutes = (caller: ReturnType<typeof callerFor>) => [
      () => caller.offerDefaults({ applicationId: id }),
      () => caller.sendOffer({ applicationId: id, terms }),
    ];
    const expertRoutes = (caller: ReturnType<typeof callerFor>) => [
      () => caller.myOffers(),
      () =>
        caller.respondToOffer({
          offerId: id,
          response: 'accept',
          requirementsRevision: 1,
          agreementHash: hashOf(''),
        }),
      () => caller.respondToOffer({ offerId: id, response: 'decline', requirementsRevision: null }),
      () => caller.myConsents(),
      () => caller.withdrawConsent({ consentId: id }),
      () =>
        caller.reconfirmConsent({
          consentId: id,
          requirementsRevision: 1,
          agreementHash: hashOf(''),
        }),
    ];
    const refused = async (routes: (() => Promise<unknown>)[], code: string) => {
      for (const route of routes) await expect(route()).rejects.toMatchObject({ code });
    };
    const signedOut = callerFor(null);
    await refused([...opsRoutes(signedOut), ...expertRoutes(signedOut)], 'UNAUTHORIZED');
    await refused(opsRoutes(callerFor(s.expert)), 'FORBIDDEN');
    await refused(expertRoutes(callerFor(s.ops)), 'FORBIDDEN');
  });

  it('refuses incomplete or invalid terms, and writes nothing', async () => {
    const s = await scenario();
    const ops = callerFor(s.ops);
    const invalid: Partial<Record<keyof OfferTermsInput, unknown>>[] = [
      { rateMinor: -1 },
      { rateMinor: 1.5 },
      { rateMinor: 2_147_483_648 },
      { currency: 'ZZZ' },
      { currency: 'eur' },
      { rateUnit: 'week' },
      { rateUnit: undefined },
      { hoursPerWeek: 0 },
      { hoursPerWeek: 169 },
      { hoursPerWeek: undefined },
      { startsOn: '2027-02-30' },
      { message: 'x'.repeat(2_001) },
      { expiresInDays: 0 },
      { expiresInDays: 31 },
    ];
    for (const change of invalid) {
      const input = { applicationId: s.application.id, terms: { ...terms, ...change } };
      await expect(ops.sendOffer(input as never), JSON.stringify(change)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    expect(await s.state()).toMatchObject({ offers: [], events: [], status: 'passed' });
  });

  it('needs a complete hash to agree, but not to decline', async () => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    const expert = callerFor(s.expert);
    const before = await s.state();
    for (const agreementHash of [undefined, '', 'a'.repeat(63), 'A'.repeat(64)]) {
      const shown = { requirementsRevision: 1, agreementHash };
      for (const request of [
        () => expert.respondToOffer({ offerId, response: 'accept', ...shown } as never),
        () => expert.reconfirmConsent({ consentId, ...shown } as never),
      ]) {
        await expect(request(), agreementHash).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
    }
    expect(await s.state()).toEqual(before);

    const declined = await scenario();
    const sent = await declined.send();
    await callerFor(declined.expert).respondToOffer({
      offerId: sent.offerId,
      response: 'decline',
      requirementsRevision: 1,
    });
    expect((await declined.state()).status).toBe('declined');
  });

  it('takes an offer from sent to agreed again, showing experts only named fields', async () => {
    const s = await scenario();
    const ops = callerFor(s.ops);
    const expert = callerFor(s.expert);
    const { offerId } = await ops.sendOffer({
      applicationId: s.application.id,
      terms: { ...agreed, message: '   ' },
    });
    const [offer] = await expert.myOffers();
    expect(offer).toMatchObject({ id: offerId, message: null, payText: payTermsText(agreed) });
    expect(offer?.expiresAt?.getTime()).toBe((offer?.sentAt?.getTime() ?? 0) + 7 * DAY_MS);
    expect(Object.keys(offer ?? {}).sort()).toEqual([
      'agreedText',
      'agreement',
      'expiresAt',
      'id',
      'jobTitle',
      'message',
      'payText',
      'projectName',
      'replacesEarlierOffer',
      'respondedAt',
      'sentAt',
      'status',
      'terms',
    ]);
    expect(Object.keys(offer?.agreement ?? {}).sort()).toEqual([
      'agreementHash',
      'requirementsRevision',
      'tests',
      'text',
    ]);
    await expert.respondToOffer({
      offerId,
      response: 'accept',
      requirementsRevision: 1,
      agreementHash: offer?.agreement?.agreementHash ?? '',
    });
    const [consent] = await expert.myConsents();
    if (consent === undefined) throw new Error('Missing consent');
    expect(consent).toMatchObject({ usable: true, status: 'active', agreeAgain: null });
    expect(JSON.stringify([offer, consent])).not.toMatch(/createdBy|clientName|score/);
    await expert.withdrawConsent({ consentId: consent.id });
    const [withdrawn] = await expert.myConsents();
    await expert.reconfirmConsent({
      consentId: consent.id,
      requirementsRevision: 1,
      agreementHash: withdrawn?.agreeAgain?.agreementHash ?? '',
    });
    expect((await s.state()).consents).toHaveLength(2);
  });
});

const projectForShare = /select .* from "projects" .* for share$/i;
const userForReconcile = /select .* from "users" .* for no key update$/i;
const projectForChange = /select .* from "projects" .* for no key update$/i;

/** Keeps a refusal as a value, so a race can return both results. */
const outcomeOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'done',
    (error: unknown) =>
      error instanceof Error && 'reason' in error ? error.reason : Promise.reject(error),
  );

type Work = (db: Db) => Promise<unknown>;

/** The first request holds the expert's row, and the second waits for that lock. */
const raceOnExpert = (expertId: string, first: Work, second: Work) =>
  lockRace(database, {
    first: (db) => outcomeOf(first(db)),
    second: (db) => outcomeOf(second(db)),
    userId: expertId,
    pauseAfter: userForUpdate,
    waitsOn: userForUpdate,
  });

describe('races', () => {
  it.each(['accept', 'withdraw'] as const)('accept and withdraw, %s first', async (first) => {
    const s = await scenario();
    const { offerId } = await s.send();
    const accept: Work = (db) => s.respond(offerId, 'accept', 1, db);
    const withdraw: Work = (db) => withdrawOffer(db, services, { opsId: s.ops.id, offerId });
    const order =
      first === 'accept' ? ([accept, withdraw] as const) : ([withdraw, accept] as const);
    expect(await raceOnExpert(s.expert.id, ...order)).toEqual(['done', 'stale_state']);
    const won = first === 'accept';
    expect(await s.state()).toMatchObject({
      status: won ? 'onboarding' : 'offered',
      offers: [{ status: won ? 'accepted' : 'withdrawn' }],
      consents: won ? [{ status: 'active' }] : [],
      types: won
        ? ['offer.accepted', 'offer.sent', 'project_consent.given']
        : ['offer.sent', 'offer.withdrawn'],
    });
  });

  it.each([
    { first: 'accept', due: true },
    { first: 'expiry', due: true },
    { first: 'accept', due: false },
    { first: 'expiry', due: false },
  ] as const)('accept and expiry, $first first, due: $due', async ({ first, due }) => {
    const s = await scenario();
    const offerId = due ? await s.insertDue() : await s.insertSent();
    const accept: Work = (db) => s.respond(offerId, 'accept', 1, db);
    const expire: Work = (db) => expireOfferIfDue(db, services, offerId);
    const order = first === 'accept' ? ([accept, expire] as const) : ([expire, accept] as const);
    const outcomes = await raceOnExpert(s.expert.id, ...order);
    expect(outcomes[first === 'accept' ? 0 : 1]).toBe(due ? 'offer_expired' : 'done');
    expect(await s.state()).toMatchObject({
      status: due ? 'offered' : 'onboarding',
      offers: [{ status: due ? 'expired' : 'accepted' }],
      types: due ? ['offer.expired'] : ['offer.accepted', 'project_consent.given'],
    });
  });

  it.each(['accept', 'pause'] as const)(
    'accept and a pause then reopening, %s first: old consent stays unusable',
    async (first) => {
      const s = await scenario();
      const { offerId } = await s.send();
      const setProject = (db: Db, status: 'active' | 'paused') =>
        db.transaction(async (tx) => {
          await tx
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.id, s.project.id))
            .for('no key update');
          await tx.update(projects).set({ status }).where(eq(projects.id, s.project.id));
          if (status === 'paused') {
            await tx
              .insert(projectStaffingState)
              .values({ projectId: s.project.id, consentGeneration: 2 });
          }
        });
      const accept: Work = (db) => s.respond(offerId, 'accept', 1, db);
      const pause: Work = (db) => setProject(db, 'paused');
      const acceptFirst = first === 'accept';
      const outcomes = await lockRace(database, {
        first: (db) => outcomeOf((acceptFirst ? accept : pause)(db)),
        second: (db) => outcomeOf((acceptFirst ? pause : accept)(db)),
        pauseAfter: acceptFirst ? projectForShare : projectForChange,
        waitsOn: acceptFirst ? projectForChange : projectForShare,
      });
      expect(outcomes).toEqual(['done', acceptFirst ? 'done' : 'project_not_active']);
      await setProject(database.db, 'active');
      const mine = await readMyConsents(database.db, s.expert.id);
      if (acceptFirst) {
        expect(mine).toMatchObject([{ status: 'active', usable: false }]);
      } else {
        expect(mine).toEqual([]);
        expect((await s.state()).offers).toMatchObject([{ status: 'sent' }]);
        await s.respond(offerId);
        expect((await s.state()).consents).toMatchObject([{ consentGeneration: 2 }]);
      }
    },
  );

  it.each(['accept', 'change'] as const)('accept and a test change, %s first', async (first) => {
    const s = await scenario();
    const { offerId } = await s.send();
    const accept: Work = (db) => s.respond(offerId, 'accept', 1, db);
    const change: Work = (db) => s.setCounters({ requirementsRevision: 2 }, db);
    const acceptFirst = first === 'accept';
    const outcomes = await lockRace(database, {
      first: (db) => outcomeOf((acceptFirst ? accept : change)(db)),
      second: (db) => outcomeOf((acceptFirst ? change : accept)(db)),
      pauseAfter: acceptFirst ? projectForShare : projectForChange,
      waitsOn: acceptFirst ? projectForChange : projectForShare,
    });
    expect(outcomes).toEqual(['done', acceptFirst ? 'done' : 'requirement_changed']);
    const saved = await s.state();
    if (acceptFirst) {
      expect(saved.consents).toMatchObject([{ requirementsRevision: 1, status: 'active' }]);
      expect(await readMyConsents(database.db, s.expert.id)).toMatchObject([{ usable: false }]);
    } else {
      expect(saved).toMatchObject({ status: 'offered', consents: [], addenda: [] });
      expect(saved.types).toEqual(['offer.sent']);
    }
  });

  // Two identical requests have only one order.
  it('two accepts save one acceptance', async () => {
    const s = await scenario();
    const { offerId } = await s.send();
    const accept: Work = (db) => s.respond(offerId, 'accept', 1, db);
    expect(await raceOnExpert(s.expert.id, accept, accept)).toEqual(['done', 'done']);
    const saved = await s.state();
    expect(saved.consents).toHaveLength(1);
    expect(saved.addenda).toHaveLength(1);
    expect(saved.types).toEqual(['offer.accepted', 'offer.sent', 'project_consent.given']);
  });

  it('two requests to agree again save one new consent', async () => {
    const s = await scenario();
    const { consentId } = await s.accepted();
    await s.setCounters({ consentGeneration: 2 });
    const again: Work = (db) => s.reconfirm(consentId, 1, db);
    expect(await raceOnExpert(s.expert.id, again, again)).toEqual(['done', 'done']);
    const saved = await s.state();
    expect(saved.consents.map(({ status }) => status)).toEqual(['expired', 'active']);
    expect(saved.addenda).toHaveLength(2);
    expect(saved.types.filter((type) => type === 'project_consent.given')).toHaveLength(2);
  });

  it.each(['replace', 'agree again'] as const)(
    'replace and agree again, %s first',
    async (first) => {
      const s = await scenario();
      const { offerId, consentId } = await s.accepted();
      await s.setCounters({ consentGeneration: 2 });
      const replace: Work = (db) => s.replace(offerId, consentId, undefined, db);
      const again: Work = (db) => s.reconfirm(consentId, 1, db);
      const replaceFirst = first === 'replace';
      const order = replaceFirst ? ([replace, again] as const) : ([again, replace] as const);
      expect(await raceOnExpert(s.expert.id, ...order)).toEqual(['done', 'stale_state']);
      const saved = await s.state();
      expect(saved.consents.map(({ status }) => status)).toEqual(
        replaceFirst ? ['cancelled'] : ['expired', 'active'],
      );
      expect(saved.links).toHaveLength(replaceFirst ? 1 : 0);
    },
  );

  it.each([
    [12_000, 13_000],
    [13_000, 12_000],
  ])('two replacements, %i then %i: only the first is saved', async (firstRate, secondRate) => {
    const s = await scenario();
    const { offerId, consentId } = await s.accepted();
    const replace =
      (rateMinor: number): Work =>
      (db) =>
        s.replace(offerId, consentId, { ...terms, rateMinor }, db);
    expect(await raceOnExpert(s.expert.id, replace(firstRate), replace(secondRate))).toEqual([
      'done',
      'stale_state',
    ]);
    const saved = await s.state();
    expect(saved.links).toHaveLength(1);
    expect(saved.offers.filter(({ status }) => status === 'sent')).toMatchObject([
      { rateMinor: firstRate },
    ]);
  });

  const actions = ['accept', 'agree again', 'replace'] as const;

  /** Everything is done except the test, whose only attempt has failed. */
  async function prepareAction(action: (typeof actions)[number]) {
    const s = await scenario({ test: true });
    await s.finishProof();
    const own = await s.attemptOwnTest();
    if (action === 'accept') {
      const { offerId } = await s.send();
      const run: Work = (on) => s.respond(offerId, 'accept', 1, on);
      return { s, own, run };
    }
    const { offerId, consentId } = await s.accepted();
    expect(await own.readStep()).toMatchObject({ status: 'failed', score: 10 });
    if (action === 'replace') {
      const run: Work = (on) => s.replace(offerId, consentId, undefined, on);
      return { s, own, run };
    }
    await withdrawConsent(database.db, { expertId: s.expert.id, consentId });
    const run: Work = (on) => s.reconfirm(consentId, 1, on);
    return { s, own, run };
  }

  const reconcile = (on: Db, attemptId: string) => {
    const handle = buildJobHandlers(createTestApp(on).deps)['pipeline.reconcile_attempt'];
    if (handle === undefined) throw new Error('Missing reconcile job');
    return handle({ attemptId }, { jobId: newId(), messageId: newId(), attempt: 1 });
  };

  // The job for another test never updates this step, so only the action can.
  it.each(
    actions.flatMap((action) => (['another', 'same'] as const).map((test) => ({ action, test }))),
  )(
    '$action waits for the real reconcile job ($test test), then uses the corrected result',
    async ({ action, test }) => {
      const { s, own, run } = await prepareAction(action);
      const other = await s.attemptOtherTest('passed', 'assessment');
      await lockRace(database, {
        first: (on) => reconcile(on, (test === 'another' ? other : own).attemptId),
        userId: s.expert.id,
        pauseAfter: userForReconcile,
        // Uses another connection, while the action waits for the expert's row.
        inspectWhileBlocked: own.correct,
        second: run,
        waitsOn: userForUpdate,
      });
      const saved = await own.readStep();
      expect(saved).toMatchObject({
        status: 'passed',
        score: 90,
        resultAttemptId: own.attemptId,
        resultBaselineId: null,
      });
      // Being ready also needs the shared result, which only this test's job
      // saves. If that job ran first, it made the application being replaced
      // ready, and replacing keeps that status.
      expect((await s.state()).status).toBe(test === 'same' ? 'ready' : 'onboarding');
      await reconcile(database.db, own.attemptId);
      expect(await own.readStep()).toEqual(saved);
      // After a replacement, there is no accepted offer to be ready with.
      expect((await s.state()).status).toBe(
        action === 'replace' && test === 'another' ? 'onboarding' : 'ready',
      );
    },
  );

  it.each(actions)(
    'the real reconcile job waits for %s, then saves the corrected result',
    async (action) => {
      const { s, own, run } = await prepareAction(action);
      // The action has read the old result and not committed when it is corrected.
      await lockRace(database, {
        first: run,
        second: async (on) => {
          await own.correct();
          return reconcile(on, own.attemptId);
        },
        waitsOn: userForReconcile,
      });
      expect(await own.readStep()).toMatchObject({
        status: 'passed',
        score: 90,
        resultAttemptId: own.attemptId,
        resultBaselineId: null,
      });
      expect((await s.state()).status).toBe(action === 'replace' ? 'onboarding' : 'ready');
    },
  );

  it.each(['accept', 'withdraw', 'agree again to an invitation'] as const)(
    '%s locks the expert profile before applications and consent',
    async (action) => {
      const db = database.db;
      const s = await scenario({ status: action === 'accept' ? 'passed' : 'onboarding' });
      let run: Work;
      let consentId: string | null = null;
      if (action === 'accept') {
        const { offerId } = await s.send();
        run = (on) => s.respond(offerId, 'accept', 1, on);
      } else if (action === 'withdraw') {
        const offerId = await s.insertAccepted(s.project.id);
        const id = await s.insertConsent({ offerId }, new Date(Date.now() + DAY_MS).toISOString());
        consentId = id;
        run = (on) => withdrawConsent(on, { expertId: s.expert.id, consentId: id });
      } else {
        // With no application to lock, nothing else locks the profile.
        await s.setStatus('passed');
        const invitation = only(
          await db
            .insert(projectInvitations)
            .values({
              ...agreed,
              projectId: s.project.id,
              expertId: s.expert.id,
              status: 'accepted',
              respondedAt: new Date(),
              expiresAt: new Date(Date.now() + DAY_MS),
              createdBy: s.ops.id,
            })
            .returning(),
        );
        const id = await s.insertConsent({ invitationId: invitation.id });
        consentId = id;
        run = (on) => s.reconfirm(id, 1, on);
      }
      await lockRace(database, {
        first: (on) =>
          on.transaction(async (tx) => {
            await tx
              .select({ id: expertProfiles.userId })
              .from(expertProfiles)
              .where(eq(expertProfiles.userId, s.expert.id))
              .for('update');
          }),
        // Fails at once if the action already holds any lock on these rows.
        inspectWhileBlocked: async () => {
          await db.transaction(async (tx) => {
            await tx
              .select({ id: applications.id })
              .from(applications)
              .where(eq(applications.expertId, s.expert.id))
              .for('update', { noWait: true });
            await tx
              .select({ id: projectConsents.id })
              .from(projectConsents)
              .where(eq(projectConsents.expertId, s.expert.id))
              .for('update', { noWait: true });
          });
        },
        second: run,
        waitsOn: /select .* from "expert_profiles" .* for key share$/i,
      });
      const { consents } = await s.state();
      expect(consents.map(({ status }) => status)).toEqual(
        action === 'accept'
          ? ['active']
          : action === 'withdraw'
            ? ['withdrawn']
            : ['expired', 'active'],
      );
      if (consentId !== null) expect(consents[0]?.id).toBe(consentId);
    },
  );
});
