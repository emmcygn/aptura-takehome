import { eq, sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db, type Tx } from './client.js';
import { RATE_UNITS } from './enums.js';
import { eraseExpertPersonalData } from './erasure.js';
import { lockExpertsForPersonalData } from './expert-lock.js';
import { newId } from './ids.js';
import {
  agreementAddenda,
  applications,
  contracts,
  headcountChallenges,
  identityVerifications,
  offers,
  offerSupersessions,
  projectAssignments,
  projectAssignmentTerms,
  projectConsents,
  projectInvitations,
  providerOperations,
  stepWaivers,
} from './schema/index.js';
import {
  makeApplication,
  makeApplicationStep,
  makeContractTemplate,
  makeJob,
  makeJobStep,
  makeProject,
  makeUser,
  rejectionOf,
  rejectionOrSuccess,
  SQLSTATE,
  sqlStateOf,
} from './testing/fixtures.js';
import { openTransaction, settledOrBlocked } from './testing/concurrency.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

let database: TestDatabase;
let db: Db;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url);
});
afterAll(async () => {
  await db.$client.end();
  await database.drop();
});

const day = 24 * 60 * 60 * 1000;
const soon = () => new Date(Date.now() + 7 * day);
const pay = { rateMinor: 4550, currency: 'GBP', rateUnit: 'task' } as const;

let ops: string;
let expert: string;
let project: string;
let application: string;

beforeEach(async () => {
  ops = (await makeUser(db, 'ops')).id;
  expert = (await makeUser(db, 'expert')).id;
  project = (await makeProject(db, ops)).id;
  const job = await makeJob(db, ops, project);
  application = (await makeApplication(db, expert, job.id)).id;
});

function only<T>([row]: T[]): T {
  if (row === undefined) throw new Error('insert returned no row');
  return row;
}

const invite = (values: Partial<typeof projectInvitations.$inferInsert> = {}) =>
  db
    .insert(projectInvitations)
    .values({
      projectId: project,
      expertId: expert,
      ...pay,
      expiresAt: soon(),
      createdBy: ops,
      ...values,
    })
    .returning();

async function makeOffer(values: Partial<typeof offers.$inferInsert> = {}) {
  const now = new Date();
  return only(
    await db
      .insert(offers)
      .values({
        applicationId: application,
        projectId: project,
        status: 'accepted',
        ...pay,
        sentAt: now,
        respondedAt: now,
        expiresAt: soon(),
        createdBy: ops,
        ...values,
      })
      .returning(),
  );
}

/** Another expert, with their own application to this project. */
async function makeStranger() {
  const id = (await makeUser(db, 'expert')).id;
  const job = await makeJob(db, ops, project);
  return { id, application: (await makeApplication(db, id, job.id)).id };
}

const consentValues = (values: Partial<typeof projectConsents.$inferInsert>) => ({
  expertId: expert,
  projectId: project,
  ...pay,
  consentGeneration: 1,
  requirementsRevision: 1,
  acceptedAt: new Date(),
  expiresAt: soon(),
  ...values,
});

const consent = (values: Partial<typeof projectConsents.$inferInsert>) =>
  db.insert(projectConsents).values(consentValues(values)).returning();

/** The exact saved time. A JavaScript date would lose its microseconds. */
const respondedAtOf = (offerId: string) =>
  sql`(SELECT responded_at FROM public.offers WHERE id = ${offerId})`;

const frozenTerms = { code: SQLSTATE.restrictViolation, constraint: 'agreed_terms_frozen' };
const linksMustMatch = { code: SQLSTATE.checkViolation, constraint: 'pipeline_links_match' };

describe('invitations and consent', () => {
  it.each(RATE_UNITS)('saves complete pay per %s', async (rateUnit) => {
    const [row] = await invite({ rateUnit });
    expect(row).toMatchObject({ rateMinor: 4550, currency: 'GBP', rateUnit });
  });

  it.each([
    { rateMinor: -1 },
    { currency: 'gbp' },
    { rateUnit: 'week' as never },
    { hoursPerWeek: 0 },
    { hoursPerWeek: 169 },
  ])('rejects %o', async (values) => {
    expect(await sqlStateOf(invite(values))).toBe(SQLSTATE.checkViolation);
  });

  it('allows one pending invitation per project and expert, and another after it ends', async () => {
    const first = only(await invite());
    expect(await sqlStateOf(invite())).toBe(SQLSTATE.uniqueViolation);
    await db
      .update(projectInvitations)
      .set({ status: 'withdrawn' })
      .where(eq(projectInvitations.id, first.id));
    expect(await invite()).toHaveLength(1);
  });

  it('needs exactly one source, and the invitation must be for this expert and project', async () => {
    const offer = await makeOffer();
    const invitation = only(await invite());
    expect(await sqlStateOf(consent({}))).toBe(SQLSTATE.checkViolation);
    expect(await sqlStateOf(consent({ offerId: offer.id, invitationId: invitation.id }))).toBe(
      SQLSTATE.checkViolation,
    );
    const other = (await makeProject(db, ops)).id;
    expect(await sqlStateOf(consent({ invitationId: invitation.id, projectId: other }))).toBe(
      SQLSTATE.foreignKeyViolation,
    );
  });

  it('keeps one active consent, freezes its terms and never reopens it', async () => {
    const offer = await makeOffer();
    const first = only(await consent({ offerId: offer.id }));
    expect(await sqlStateOf(consent({ offerId: offer.id }))).toBe(SQLSTATE.uniqueViolation);
    const update = (values: Partial<typeof projectConsents.$inferInsert>) =>
      db.update(projectConsents).set(values).where(eq(projectConsents.id, first.id)).execute();
    expect(await sqlStateOf(update({ rateUnit: 'hour' }))).toBe(SQLSTATE.restrictViolation);
    expect(await sqlStateOf(update({ expiresAt: new Date(Date.now() + 90 * day) }))).toBe(
      SQLSTATE.restrictViolation,
    );
    await update({ status: 'withdrawn', endedAt: new Date() });
    expect(await sqlStateOf(update({ status: 'active', endedAt: null }))).toBe(
      SQLSTATE.restrictViolation,
    );
    expect(await consent({ offerId: offer.id })).toHaveLength(1);
  });

  it('freezes an addendum, except for clearing its text', async () => {
    const offer = await makeOffer();
    const saved = only(await consent({ offerId: offer.id }));
    const addendum = {
      expertId: expert,
      offerId: offer.id,
      termsText: '£45.50 per task (GBP)',
      acceptedAt: new Date(),
    };
    // Project details are all set, or none are.
    expect(
      await sqlStateOf(db.insert(agreementAddenda).values({ ...addendum, projectId: project })),
    ).toBe(SQLSTATE.checkViolation);
    const row = only(
      await db
        .insert(agreementAddenda)
        .values({
          ...addendum,
          projectId: project,
          consentId: saved.id,
          consentGeneration: 1,
          requirementsRevision: 1,
        })
        .returning(),
    );
    const update = (termsText: string | null) =>
      db
        .update(agreementAddenda)
        .set({ termsText })
        .where(eq(agreementAddenda.id, row.id))
        .execute();
    expect(await sqlStateOf(update('Something else'))).toBe(SQLSTATE.restrictViolation);
    await update(null);
    expect(await sqlStateOf(update(row.termsText))).toBe(SQLSTATE.restrictViolation);
  });
});

describe('provider operations', () => {
  const operation = (values: Partial<typeof providerOperations.$inferInsert> = {}) =>
    db
      .insert(providerOperations)
      .values({ expertId: expert, kind: 'identity', provider: 'fake', ...values })
      .returning();

  async function makeIdentity() {
    return only(
      await db
        .insert(identityVerifications)
        .values({ expertId: expert, provider: 'fake', providerReference: crypto.randomUUID() })
        .returning(),
    ).id;
  }

  it('allows one live operation of each kind, and another after it ends', async () => {
    const first = only(await operation());
    expect(await sqlStateOf(operation())).toBe(SQLSTATE.uniqueViolation);
    await db
      .update(providerOperations)
      .set({ state: 'cancelled', endedAt: new Date() })
      .where(eq(providerOperations.id, first.id));
    expect(await operation()).toHaveLength(1);
  });

  it('keeps a link only while the work is open or waiting', async () => {
    const identityVerificationId = await makeIdentity();
    const url = 'https://provider.example/check';
    expect(await sqlStateOf(operation({ url }))).toBe(SQLSTATE.checkViolation);
    expect(await sqlStateOf(operation({ state: 'open', identityVerificationId }))).toBe(
      SQLSTATE.checkViolation,
    );
    expect(await sqlStateOf(operation({ state: 'open', url }))).toBe(SQLSTATE.checkViolation);
    expect(
      await sqlStateOf(
        operation({ state: 'approved', url, identityVerificationId, endedAt: new Date() }),
      ),
    ).toBe(SQLSTATE.checkViolation);
    expect(await operation({ state: 'open', url, identityVerificationId })).toHaveLength(1);
  });

  it('ties each kind to its own record, and reopens only rejected work', async () => {
    const { template, version } = await makeContractTemplate(db, ops);
    const contract = only(
      await db
        .insert(contracts)
        .values({ expertId: expert, templateId: template.id, templateVersionId: version.id })
        .returning(),
    );
    expect(await sqlStateOf(operation({ kind: 'contract' }))).toBe(SQLSTATE.checkViolation);
    expect(await sqlStateOf(operation({ contractId: contract.id }))).toBe(SQLSTATE.checkViolation);
    expect(await operation({ kind: 'contract', contractId: contract.id })).toHaveLength(1);
    expect(
      await sqlStateOf(
        operation({
          state: 'cancelled',
          endedAt: new Date(),
          reopenedAt: new Date(),
          reopenedBy: ops,
        }),
      ),
    ).toBe(SQLSTATE.checkViolation);
  });
});

describe('links to other records', () => {
  const changes = [
    { rateMinor: 4551 },
    { currency: 'EUR' },
    { rateUnit: 'case' },
    { hoursPerWeek: 10 },
    { startsOn: '2027-01-04' },
  ] as const;

  const addendum = (
    values: Omit<Partial<typeof agreementAddenda.$inferInsert>, 'acceptedAt'> & {
      acceptedAt?: Date | SQL;
    },
  ) =>
    db
      .insert(agreementAddenda)
      .values({ expertId: expert, termsText: 'Terms', acceptedAt: new Date(), ...values })
      .returning();

  it('only accepts consent to this expert’s own offer, for this project, once it is sent', async () => {
    const stranger = await makeStranger();
    const theirs = await makeOffer({ applicationId: stranger.application });
    const otherProject = (await makeProject(db, ops)).id;
    const mine = await makeOffer();
    for (const values of [{ offerId: theirs.id }, { offerId: mine.id, projectId: otherProject }]) {
      expect(await sqlStateOf(consent(values))).toBe(SQLSTATE.checkViolation);
    }
    await db.update(offers).set({ status: 'withdrawn' }).where(eq(offers.id, mine.id));
    const draft = await makeOffer({ status: 'draft', sentAt: null, respondedAt: null });
    expect(await sqlStateOf(consent({ offerId: draft.id }))).toBe(SQLSTATE.checkViolation);
  });

  it.each(changes)(
    'rejects consent that differs from its offer or invitation by %o',
    async (change) => {
      const offer = await makeOffer();
      const invitation = only(await invite());
      expect(await sqlStateOf(consent({ offerId: offer.id, ...change }))).toBe(
        SQLSTATE.checkViolation,
      );
      expect(await sqlStateOf(consent({ invitationId: invitation.id, ...change }))).toBe(
        SQLSTATE.checkViolation,
      );
      expect(await consent({ invitationId: invitation.id })).toHaveLength(1);
    },
  );

  it('only accepts agreement text for this expert’s own offer, consent and counters', async () => {
    const stranger = await makeStranger();
    const theirs = await makeOffer({ applicationId: stranger.application });
    const offer = await makeOffer();
    const saved = only(await consent({ offerId: offer.id }));
    const project_ = {
      offerId: offer.id,
      projectId: project,
      consentId: saved.id,
      consentGeneration: 1,
      requirementsRevision: 1,
    };
    for (const values of [
      { offerId: theirs.id },
      // A project offer always needs its project details.
      { offerId: offer.id },
      { ...project_, requirementsRevision: 2 },
      { ...project_, consentGeneration: 2 },
    ]) {
      expect(await sqlStateOf(addendum(values))).toBe(SQLSTATE.checkViolation);
    }
    expect(await addendum(project_)).toHaveLength(1);
  });

  it('accepts text with no project once, for an offer accepted before consent was saved', async () => {
    const old = await makeOffer();
    const text = { offerId: old.id, acceptedAt: respondedAtOf(old.id) };
    expect(await addendum(text)).toHaveLength(1);
    expect(await rejectionOf(addendum(text))).toEqual(linksMustMatch);
    await db.update(offers).set({ status: 'withdrawn' }).where(eq(offers.id, old.id));

    const open = await makeOffer({ status: 'sent', respondedAt: null });
    expect(await sqlStateOf(addendum({ offerId: open.id }))).toBe(SQLSTATE.checkViolation);
  });

  it('accepts agreement text with no consent for an offer with no project', async () => {
    const offer = await makeOffer({ projectId: null });
    expect(await addendum({ offerId: offer.id })).toHaveLength(1);
    expect(await sqlStateOf(consent({ offerId: offer.id }))).toBe(SQLSTATE.checkViolation);
  });

  it('only replaces an offer with another sent offer on the same application', async () => {
    const stranger = await makeStranger();
    const old = await makeOffer({ status: 'withdrawn' });
    const next = await makeOffer({ status: 'sent', respondedAt: null });
    const theirs = await makeOffer({ applicationId: stranger.application });
    const replace = (newOfferId: string) =>
      db
        .insert(offerSupersessions)
        .values({ oldOfferId: old.id, newOfferId, createdBy: ops })
        .returning();
    expect(await sqlStateOf(replace(theirs.id))).toBe(SQLSTATE.checkViolation);
    expect(await replace(next.id)).toHaveLength(1);
  });

  it('only links provider work to this expert’s own records, and keeps their owner', async () => {
    const stranger = await makeStranger();
    const { template, version } = await makeContractTemplate(db, ops);
    const makeContract = async (expertId: string) =>
      only(
        await db
          .insert(contracts)
          .values({ expertId, templateId: template.id, templateVersionId: version.id })
          .returning(),
      ).id;
    const makeCheck = async (expertId: string) =>
      only(
        await db
          .insert(identityVerifications)
          .values({ expertId, provider: 'fake', providerReference: crypto.randomUUID() })
          .returning(),
      ).id;
    const work = (values: Partial<typeof providerOperations.$inferInsert>) =>
      db
        .insert(providerOperations)
        .values({ expertId: expert, kind: 'identity', provider: 'fake', ...values })
        .returning();
    const open = { state: 'open', url: 'https://provider.example/check' } as const;

    expect(
      await sqlStateOf(work({ kind: 'contract', contractId: await makeContract(stranger.id) })),
    ).toBe(SQLSTATE.checkViolation);
    expect(
      await sqlStateOf(work({ ...open, identityVerificationId: await makeCheck(stranger.id) })),
    ).toBe(SQLSTATE.checkViolation);

    const contractId = await makeContract(expert);
    const identityVerificationId = await makeCheck(expert);
    await work({ kind: 'contract', contractId });
    await work({ ...open, identityVerificationId });
    for (const move of [
      () => db.update(contracts).set({ expertId: stranger.id }).where(eq(contracts.id, contractId)),
      () =>
        db
          .update(identityVerifications)
          .set({ expertId: stranger.id })
          .where(eq(identityVerifications.id, identityVerificationId)),
    ]) {
      expect(await sqlStateOf(move().execute())).toBe(SQLSTATE.restrictViolation);
    }
  });

  it.each(changes)(
    'rejects assignment terms that differ from the consent by %o',
    async (change) => {
      const saved = only(await consent({ offerId: (await makeOffer()).id }));
      const assignment = only(
        await db
          .insert(projectAssignments)
          .values({ projectId: project, expertId: expert, assignedBy: ops })
          .returning(),
      );
      const terms = { assignmentId: assignment.id, consentId: saved.id, ...pay };
      expect(
        await sqlStateOf(db.insert(projectAssignmentTerms).values({ ...terms, ...change })),
      ).toBe(SQLSTATE.checkViolation);
      expect(await db.insert(projectAssignmentTerms).values(terms).returning()).toHaveLength(1);
    },
  );

  it('only accepts assignment terms for the same expert and project, and keeps both', async () => {
    const stranger = await makeStranger();
    const saved = only(await consent({ offerId: (await makeOffer()).id }));
    const otherProject = (await makeProject(db, ops)).id;
    const assign = async (projectId: string, expertId: string) =>
      only(
        await db
          .insert(projectAssignments)
          .values({ projectId, expertId, assignedBy: ops })
          .returning(),
      ).id;
    const terms = (assignmentId: string) =>
      db
        .insert(projectAssignmentTerms)
        .values({ assignmentId, consentId: saved.id, ...pay })
        .returning();
    expect(await sqlStateOf(terms(await assign(project, stranger.id)))).toBe(
      SQLSTATE.checkViolation,
    );
    expect(await sqlStateOf(terms(await assign(otherProject, expert)))).toBe(
      SQLSTATE.checkViolation,
    );
    const mine = await assign(project, expert);
    expect(await terms(mine)).toHaveLength(1);
    expect(
      await sqlStateOf(
        db
          .update(projectAssignments)
          .set({ projectId: otherProject })
          .where(eq(projectAssignments.id, mine))
          .execute(),
      ),
    ).toBe(SQLSTATE.restrictViolation);
  });
});

describe('sent offers and finished invitations', () => {
  it.each([
    { rateMinor: 4551 },
    { currency: 'EUR' },
    { rateUnit: 'case' as const },
    { hoursPerWeek: 10 },
    { startsOn: '2027-01-04' },
    { projectId: null },
    { expiresAt: new Date('2030-01-01T00:00:00Z') },
    { sentAt: new Date('2026-01-01T00:00:00Z') },
    { status: 'draft' as const },
  ])('cannot change a sent offer to %o', async (change) => {
    const offer = await makeOffer({ status: 'sent', respondedAt: null });
    expect(
      await sqlStateOf(db.update(offers).set(change).where(eq(offers.id, offer.id)).execute()),
    ).toBe(SQLSTATE.restrictViolation);
  });

  it('can still edit and send a draft, then answer, withdraw and clear the message', async () => {
    const offer = await makeOffer({
      status: 'draft',
      sentAt: null,
      respondedAt: null,
      message: 'Hello',
    });
    for (const change of [
      { rateMinor: 5000 },
      { status: 'sent' as const, sentAt: new Date() },
      { status: 'accepted' as const, respondedAt: new Date() },
      { status: 'withdrawn' as const, message: null },
    ]) {
      await db.update(offers).set(change).where(eq(offers.id, offer.id));
    }
    const [saved] = await db.select().from(offers).where(eq(offers.id, offer.id));
    expect(saved).toMatchObject({ rateMinor: 5000, status: 'withdrawn', message: null });
  });

  it('cannot move a sent offer to another application, or change its ID', async () => {
    const offer = await makeOffer();
    const stranger = await makeStranger();
    for (const change of [{ applicationId: stranger.application }, { id: newId() }]) {
      expect(
        await rejectionOf(db.update(offers).set(change).where(eq(offers.id, offer.id)).execute()),
      ).toEqual(frozenTerms);
    }
  });

  it.each([
    { from: 'accepted', change: { status: 'sent', respondedAt: null } },
    { from: 'accepted', change: { status: 'declined' } },
    { from: 'accepted', change: { respondedAt: new Date('2030-01-01T00:00:00Z') } },
    { from: 'accepted', change: { status: 'withdrawn', respondedAt: null } },
    { from: 'withdrawn', change: { status: 'accepted' } },
  ] as const)('keeps an answer: $from cannot become $change', async ({ from, change }) => {
    const offer = await makeOffer({ status: from });
    expect(
      await rejectionOf(db.update(offers).set(change).where(eq(offers.id, offer.id)).execute()),
    ).toEqual(frozenTerms);
  });

  it('cannot reopen an invitation or change when it was answered', async () => {
    const invitation = only(await invite());
    const update = (values: Partial<typeof projectInvitations.$inferInsert>) =>
      db
        .update(projectInvitations)
        .set(values)
        .where(eq(projectInvitations.id, invitation.id))
        .execute();
    await update({ status: 'declined', respondedAt: new Date() });
    for (const change of [
      { status: 'pending' as const, respondedAt: null },
      { respondedAt: new Date('2030-01-01T00:00:00Z') },
    ]) {
      expect(await rejectionOf(update(change))).toEqual(frozenTerms);
    }
  });
});

describe('links checked while other work is running', () => {
  const addText = (tx: Db | Tx, offerId: string) =>
    tx
      .insert(agreementAddenda)
      .values({
        expertId: expert,
        offerId,
        termsText: 'Terms',
        acceptedAt: respondedAtOf(offerId),
      })
      .execute();

  /** Checks that `second` waits for `first`, then returns how it ended. */
  async function race(first: (tx: Tx) => Promise<unknown>, second: (tx: Tx) => Promise<unknown>) {
    const one = await openTransaction(db);
    const two = await openTransaction(db);
    try {
      await first(one.tx);
      const outcome = rejectionOrSuccess(second(two.tx));
      expect(await settledOrBlocked(outcome, db, two.pid, one.pid)).toBe('blocked');
      await one.commit();
      return await outcome;
    } finally {
      await one.rollback();
      await two.rollback();
    }
  }

  it('reports each missing record by its own foreign key', async () => {
    const offer = await makeOffer();
    const saved = only(await consent({ offerId: offer.id }));
    const missing = newId();
    const text = { expertId: expert, termsText: 'Terms', acceptedAt: new Date() };
    const revisions = { consentGeneration: 1, requirementsRevision: 1 };
    const checks: [string, () => Promise<unknown>][] = [
      ['project_consents_offer_fk', () => consent({ offerId: missing })],
      ['project_consents_invitation_fk', () => consent({ invitationId: missing })],
      [
        'agreement_addenda_offer_fk',
        () => db.insert(agreementAddenda).values({ ...text, offerId: missing }),
      ],
      [
        'agreement_addenda_consent_fk',
        () =>
          db.insert(agreementAddenda).values({
            ...text,
            ...revisions,
            offerId: offer.id,
            projectId: project,
            consentId: missing,
          }),
      ],
      [
        'offer_supersessions_old_offer_fk',
        () =>
          db
            .insert(offerSupersessions)
            .values({ oldOfferId: missing, newOfferId: newId(), createdBy: ops }),
      ],
      [
        'offer_supersessions_new_offer_fk',
        () =>
          db
            .insert(offerSupersessions)
            .values({ oldOfferId: offer.id, newOfferId: missing, createdBy: ops }),
      ],
      [
        'provider_operations_contract_fk',
        () =>
          db.insert(providerOperations).values({
            expertId: expert,
            kind: 'contract',
            provider: 'fake',
            contractId: missing,
          }),
      ],
      [
        'project_assignment_terms_assignment_fk',
        () =>
          db
            .insert(projectAssignmentTerms)
            .values({ assignmentId: missing, consentId: saved.id, ...pay }),
      ],
      [
        'project_assignment_terms_assignment_fk',
        () =>
          db.insert(projectAssignmentTerms).values({
            assignmentId: missing,
            consentId: saved.id,
            ...pay,
            overTargetReason: 'Reason',
          }),
      ],
      [
        'step_waivers_application_step_fk',
        () =>
          db
            .insert(stepWaivers)
            .values({ applicationStepId: missing, reason: 'Reason', waivedBy: ops }),
      ],
    ];
    for (const [constraint, write] of checks) {
      expect(await rejectionOf(write())).toEqual({
        code: SQLSTATE.foreignKeyViolation,
        constraint,
      });
    }
  });

  it('refuses consent when its offer is saved after the link check but before the foreign key check', async () => {
    // Another active consent makes the insert wait on the unique index, after
    // its trigger. The offer is saved in that gap, with different pay.
    const older = await makeOffer({ status: 'withdrawn' });
    const offerId = newId();
    const now = new Date();
    const holding = await openTransaction(db);
    const sending = await openTransaction(db);
    const agreeing = await openTransaction(db);
    try {
      await holding.tx.insert(projectConsents).values(consentValues({ offerId: older.id }));
      await sending.tx.insert(offers).values({
        id: offerId,
        applicationId: application,
        projectId: project,
        status: 'accepted',
        ...pay,
        sentAt: now,
        respondedAt: now,
        expiresAt: soon(),
        createdBy: ops,
      });
      const outcome = rejectionOrSuccess(
        agreeing.tx
          .insert(projectConsents)
          .values(consentValues({ offerId, rateMinor: 1 }))
          .execute(),
      );
      await settledOrBlocked(outcome, db, agreeing.pid, holding.pid);
      await sending.commit();
      await holding.rollback();
      expect(await outcome).toEqual({
        code: SQLSTATE.foreignKeyViolation,
        constraint: 'project_consents_offer_fk',
      });
    } finally {
      await holding.rollback();
      await sending.rollback();
      await agreeing.rollback();
    }
  });

  it('saves earlier text for an offer only once when two writers race', async () => {
    const offer = await makeOffer();
    const outcome = await race(
      (tx) => addText(tx, offer.id),
      (tx) => addText(tx, offer.id),
    );
    expect(outcome).toEqual(linksMustMatch);
  });

  it('refuses earlier text when consent is being saved first', async () => {
    const offer = await makeOffer();
    const outcome = await race(
      (tx) => tx.insert(projectConsents).values(consentValues({ offerId: offer.id })),
      (tx) => addText(tx, offer.id),
    );
    expect(outcome).toEqual(linksMustMatch);
  });

  it('needs READ COMMITTED to save earlier text or move a record', async () => {
    const offer = await makeOffer();
    const stranger = await makeStranger();
    const at = (work: (tx: Tx) => Promise<unknown>) =>
      rejectionOf(db.transaction(work, { isolationLevel: 'repeatable read' }));
    expect(await at((tx) => addText(tx, offer.id))).toEqual({
      code: SQLSTATE.invalidTransactionState,
      constraint: 'agreement_addenda_read_committed',
    });
    expect(
      await at((tx) =>
        tx
          .update(applications)
          .set({ expertId: stranger.id })
          .where(eq(applications.id, application)),
      ),
    ).toEqual({
      code: SQLSTATE.invalidTransactionState,
      constraint: 'pipeline_linked_owner_read_committed',
    });
  });

  it('keeps an application’s owner and its consent together, whichever is saved first', async () => {
    const stranger = await makeStranger();
    const offer = await makeOffer();
    const move = (tx: Tx) =>
      tx
        .update(applications)
        .set({ expertId: stranger.id })
        .where(eq(applications.id, application))
        .execute();
    const save = (tx: Tx) =>
      tx
        .insert(projectConsents)
        .values(consentValues({ offerId: offer.id }))
        .execute();
    expect(await race(save, move)).toEqual({
      code: SQLSTATE.restrictViolation,
      constraint: 'pipeline_linked_owner_frozen',
    });

    const other = await makeStranger();
    const theirOffer = await makeOffer({ applicationId: other.application });
    expect(
      await race(
        (tx) =>
          tx
            .update(applications)
            .set({ expertId: stranger.id })
            .where(eq(applications.id, other.application)),
        (tx) =>
          tx
            .insert(projectConsents)
            .values(consentValues({ offerId: theirOffer.id, expertId: other.id })),
      ),
    ).toEqual(linksMustMatch);
  });

  it('cannot change the expert on an assignment that has terms', async () => {
    const stranger = await makeStranger();
    const saved = only(await consent({ offerId: (await makeOffer()).id }));
    const assignment = only(
      await db
        .insert(projectAssignments)
        .values({ projectId: project, expertId: expert, assignedBy: ops })
        .returning(),
    );
    await db
      .insert(projectAssignmentTerms)
      .values({ assignmentId: assignment.id, consentId: saved.id, ...pay });
    expect(
      await rejectionOf(
        db
          .update(projectAssignments)
          .set({ expertId: stranger.id })
          .where(eq(projectAssignments.id, assignment.id))
          .execute(),
      ),
    ).toEqual({
      code: SQLSTATE.restrictViolation,
      constraint: 'pipeline_linked_owner_frozen',
    });
  });

  it('checks the owner again before saving a private reason', async () => {
    const stranger = await makeStranger();
    const { jobId } = only(
      await db.select().from(applications).where(eq(applications.id, application)),
    );
    const jobStep = await makeJobStep(db, jobId, 1, 'cv');
    const step = await makeApplicationStep(db, { id: application, jobId }, jobStep.id);
    const saved = only(await consent({ offerId: (await makeOffer()).id }));
    const assignment = only(
      await db
        .insert(projectAssignments)
        .values({ projectId: project, expertId: expert, assignedBy: ops })
        .returning(),
    );
    const retry = { code: SQLSTATE.serializationFailure, constraint: null };

    const spare = await makeStranger();
    const spareJob = only(
      await db.select().from(applications).where(eq(applications.id, spare.application)),
    );
    const spareStep = await makeApplicationStep(
      db,
      { id: spare.application, jobId: spareJob.jobId },
      (await makeJobStep(db, spareJob.jobId, 1, 'cv')).id,
    );
    expect(
      await race(
        async (tx) => {
          await lockExpertsForPersonalData(tx, [spare.id, stranger.id]);
          await tx
            .update(applications)
            .set({ expertId: stranger.id })
            .where(eq(applications.id, spare.application));
        },
        (tx) =>
          tx
            .insert(stepWaivers)
            .values({ applicationStepId: spareStep.id, reason: 'Reason', waivedBy: ops }),
      ),
    ).toEqual(retry);

    expect(
      await race(
        async (tx) => {
          await lockExpertsForPersonalData(tx, [expert, stranger.id]);
          await tx
            .update(projectAssignments)
            .set({ expertId: stranger.id })
            .where(eq(projectAssignments.id, assignment.id));
        },
        (tx) =>
          tx.insert(projectAssignmentTerms).values({
            assignmentId: assignment.id,
            consentId: saved.id,
            ...pay,
            overTargetReason: 'Reason',
          }),
      ),
    ).toEqual(retry);

    // The step still belongs to the same expert, so this works.
    expect(
      await db
        .insert(stepWaivers)
        .values({ applicationStepId: step.id, reason: 'Already checked by phone', waivedBy: ops })
        .returning(),
    ).toHaveLength(1);
  });
});

describe('staffing records', () => {
  it('uses each consent for one assignment and freezes its terms', async () => {
    const saved = only(await consent({ offerId: (await makeOffer()).id }));
    const assignments = await db
      .insert(projectAssignments)
      .values([
        {
          projectId: project,
          expertId: expert,
          assignedBy: ops,
          status: 'completed',
          endedAt: new Date(Date.now() + day),
        },
        { projectId: project, expertId: expert, assignedBy: ops },
      ])
      .returning();
    const terms = (assignmentId: string) =>
      db.insert(projectAssignmentTerms).values({ assignmentId, consentId: saved.id, ...pay });
    const [first, second] = assignments;
    if (first === undefined || second === undefined) throw new Error('missing assignments');
    await terms(first.id);
    expect(await sqlStateOf(terms(second.id))).toBe(SQLSTATE.uniqueViolation);
    expect(
      await sqlStateOf(
        db
          .update(projectAssignmentTerms)
          .set({ rateUnit: 'case' })
          .where(eq(projectAssignmentTerms.assignmentId, first.id))
          .execute(),
      ),
    ).toBe(SQLSTATE.restrictViolation);
  });

  it('only accepts a headcount challenge for this person’s application and consent', async () => {
    const saved = only(await consent({ offerId: (await makeOffer()).id }));
    const challenge = (values: Partial<typeof headcountChallenges.$inferInsert> = {}) =>
      db
        .insert(headcountChallenges)
        .values({
          actorId: ops,
          projectId: project,
          expertId: expert,
          applicationId: application,
          consentId: saved.id,
          seenActive: 2,
          seenTarget: 2,
          capacityRevision: 1,
          expiresAt: soon(),
          ...values,
        })
        .returning();
    const stranger = (await makeUser(db, 'expert')).id;
    expect(await sqlStateOf(challenge({ expertId: stranger }))).toBe(SQLSTATE.foreignKeyViolation);
    expect(await sqlStateOf(challenge({ seenActive: 1 }))).toBe(SQLSTATE.checkViolation);
    expect(await challenge()).toHaveLength(1);
  });
});

it('refuses new personal text and provider work after erasure', async () => {
  const pending = only(await invite({ message: 'Please join us.' }));
  await db
    .update(projectInvitations)
    .set({ message: null, status: 'withdrawn' })
    .where(eq(projectInvitations.id, pending.id));
  const offer = await makeOffer();
  const saved = only(await consent({ offerId: offer.id }));
  const assignment = only(
    await db
      .insert(projectAssignments)
      .values({ projectId: project, expertId: expert, assignedBy: ops })
      .returning(),
  );
  const { jobId } = only(
    await db.select().from(applications).where(eq(applications.id, application)),
  );
  const jobStep = await makeJobStep(db, jobId, 1, 'cv');
  const step = await makeApplicationStep(db, { id: application, jobId }, jobStep.id);
  await db.transaction((tx) => eraseExpertPersonalData(tx, expert, { actorUserId: ops }));
  const reason = 'A private reason about this person';
  const terms = { assignmentId: assignment.id, consentId: saved.id, ...pay };
  for (const write of [
    () => db.insert(stepWaivers).values({ applicationStepId: step.id, reason, waivedBy: ops }),
    () => db.insert(projectAssignmentTerms).values({ ...terms, overTargetReason: reason }),
    () => invite({ message: 'Please join us.' }),
    () =>
      db.insert(agreementAddenda).values({
        expertId: expert,
        offerId: offer.id,
        termsText: 'Terms',
        acceptedAt: new Date(),
      }),
    () =>
      db.insert(providerOperations).values({
        expertId: expert,
        kind: 'identity',
        provider: 'fake',
      }),
  ]) {
    expect(await sqlStateOf(write())).toBe(SQLSTATE.restrictViolation);
  }
  // History without a private reason can still be saved.
  expect(await db.insert(projectAssignmentTerms).values(terms).returning()).toHaveLength(1);
});
