import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { RATE_UNITS } from './enums.js';
import { eraseExpertPersonalData } from './erasure.js';
import {
  agreementAddenda,
  contracts,
  headcountChallenges,
  identityVerifications,
  offers,
  projectAssignments,
  projectAssignmentTerms,
  projectConsents,
  projectInvitations,
  providerOperations,
} from './schema/index.js';
import {
  makeApplication,
  makeContractTemplate,
  makeJob,
  makeProject,
  makeUser,
  SQLSTATE,
  sqlStateOf,
} from './testing/fixtures.js';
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

async function makeOffer() {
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
      })
      .returning(),
  );
}

const consent = (values: Partial<typeof projectConsents.$inferInsert>) =>
  db
    .insert(projectConsents)
    .values({
      expertId: expert,
      projectId: project,
      ...pay,
      consentGeneration: 1,
      requirementsRevision: 1,
      acceptedAt: new Date(),
      expiresAt: soon(),
      ...values,
    })
    .returning();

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

describe('staffing records', () => {
  it('uses each consent for one assignment and freezes its terms', async () => {
    const saved = only(await consent({ offerId: (await makeOffer()).id }));
    const assignments = await db
      .insert(projectAssignments)
      .values([
        { projectId: project, expertId: expert, assignedBy: ops },
        {
          projectId: (await makeProject(db, ops)).id,
          expertId: expert,
          assignedBy: ops,
        },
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
  await db.transaction((tx) => eraseExpertPersonalData(tx, expert, { actorUserId: ops }));
  for (const write of [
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
});
