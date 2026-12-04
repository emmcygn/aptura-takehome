import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db, type Tx } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { lockExpertsForPersonalData } from './expert-lock.js';
import { newId } from './ids.js';
import { MIGRATIONS_FOLDER, runMigrations } from './migrate.js';
import {
  agreementAddenda,
  applicationDecisionRequests,
  applications,
  contracts,
  identityVerifications,
  offers,
  offerSupersessions,
  projectAssignments,
  projectAssignmentTerms,
  projectConsents,
  projectInvitations,
  providerOperations,
  stepWaivers,
  users,
} from './schema/index.js';
import { openTransaction, settledOrBlocked } from './testing/concurrency.js';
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
} from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';
import { assertContentsPreserved, readTableContents } from './testing/migration-contents.js';
import { createScratchDatabase, migrationsUpTo } from './testing/scratch.js';

const pipelineTag = '20261201114504_pipeline_tables';
const pay = { rateMinor: 4550, currency: 'GBP', rateUnit: 'task' } as const;
const acceptedAt = '2026-11-30T12:00:00.123456Z';
const expiresAt = new Date('2099-01-01T00:00:00Z');
const reason = 'A private review reason';
const frozen = { code: '23001', constraint: 'agreed_terms_frozen' };
const ownerFrozen = { code: '23001', constraint: 'pipeline_linked_owner_frozen' };
const mismatch = { code: '23514', constraint: 'pipeline_links_match' };
const erased = { code: '23001', constraint: 'expert_personal_data_erased' };
const missing = (constraint: string) => ({ code: '23503', constraint });

function only<T>(rows: T[]): T {
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (row === undefined) throw new Error('Expected one row');
  return row;
}

let database: TestDatabase;
let db: Db;
let ops: string;
let expert: string;
let project: string;
let application: Awaited<ReturnType<typeof makeApplication>>;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url, { max: 6 });
});

afterAll(async () => {
  await db?.$client.end();
  await database?.drop();
});

beforeEach(async () => {
  ops = (await makeUser(db, 'ops')).id;
  expert = (await makeUser(db, 'expert')).id;
  project = (await makeProject(db, ops)).id;
  application = await makeApplication(db, expert, (await makeJob(db, ops, project)).id);
});

const offerValues = () => ({
  applicationId: application.id,
  projectId: project,
  ...pay,
  status: 'accepted' as const,
  sentAt: new Date('2026-11-29T12:00:00Z'),
  respondedAt: sql`${acceptedAt}::timestamptz`,
  expiresAt,
  createdBy: ops,
});
const makeOffer = async (overrides: Partial<typeof offers.$inferInsert> = {}) =>
  only(
    await db
      .insert(offers)
      .values({ ...offerValues(), ...overrides })
      .returning(),
  );
const invitationValues = () => ({
  expertId: expert,
  projectId: project,
  ...pay,
  expiresAt,
  createdBy: ops,
});
const makeInvitation = async (overrides: Partial<typeof projectInvitations.$inferInsert> = {}) =>
  only(
    await db
      .insert(projectInvitations)
      .values({ ...invitationValues(), ...overrides })
      .returning(),
  );
const counters = { consentGeneration: 1, requirementsRevision: 1 };
const consentValues = (source: { offerId: string } | { invitationId: string }) => ({
  expertId: expert,
  projectId: project,
  ...source,
  ...pay,
  ...counters,
  acceptedAt: new Date(acceptedAt),
  expiresAt,
});
const makeConsent = async (offerId: string) =>
  only(await db.insert(projectConsents).values(consentValues({ offerId })).returning());
const textValues = () => ({
  expertId: expert,
  termsText: 'The agreed terms',
  acceptedAt: sql`${acceptedAt}::timestamptz`,
});
const addendumValues = (consent: typeof projectConsents.$inferSelect) => ({
  ...textValues(),
  ...counters,
  projectId: project,
  consentId: consent.id,
  offerId: consent.offerId,
  invitationId: consent.invitationId,
});
const makeStep = async (parent = application) =>
  makeApplicationStep(db, parent, (await makeJobStep(db, parent.jobId, 1, 'cv')).id);
const makeAssignment = async () =>
  only(
    await db
      .insert(projectAssignments)
      .values({ expertId: expert, projectId: project, assignedBy: ops })
      .returning(),
  );
const operationValues = () => ({ expertId: expert, kind: 'identity' as const, provider: 'fake' });
const identityValues = (expertId: string) => ({
  expertId,
  provider: 'fake',
  providerReference: newId(),
});
async function contractValues(expertId: string) {
  const { template, version } = await makeContractTemplate(db, ops);
  return { expertId, templateId: template.id, templateVersionId: version.id };
}

async function race(first: (tx: Tx) => Promise<unknown>, second: (tx: Tx) => Promise<unknown>) {
  const holder = await openTransaction(db);
  const waiter = await openTransaction(db);
  try {
    await first(holder.tx);
    const outcome = rejectionOrSuccess(second(waiter.tx));
    expect(await settledOrBlocked(outcome, db, waiter.pid, holder.pid)).toBe('blocked');
    await holder.commit();
    const result = await outcome;
    if (result === 'succeeded') await waiter.commit();
    return result;
  } finally {
    await holder.rollback();
    await waiter.rollback();
  }
}

describe('retained agreement evidence', () => {
  it('requires text on insert and preserves multiple texts for an evergreen offer', async () => {
    const { id: offerId } = await makeOffer({ projectId: null });
    const values = { ...textValues(), offerId };
    expect(
      await rejectionOf(db.insert(agreementAddenda).values({ ...values, termsText: null })),
    ).toEqual({ code: '23514', constraint: 'agreement_addenda_text_required' });
    await db.insert(agreementAddenda).values([values, values]);
    expect(await db.$count(agreementAddenda, eq(agreementAddenda.offerId, offerId))).toBe(2);
  });

  it('requires the exact database response time and no test IDs for legacy project text', async () => {
    const { id: offerId, respondedAt } = await makeOffer();
    if (respondedAt === null) throw new Error('Missing offer response');
    const values = { ...textValues(), offerId };
    for (const override of [{ acceptedAt: respondedAt }, { testAssessmentIds: [newId()] }]) {
      expect(
        await rejectionOf(db.insert(agreementAddenda).values({ ...values, ...override })),
      ).toEqual(mismatch);
    }
    await db.insert(agreementAddenda).values(values);
    expect(await rejectionOf(db.insert(agreementAddenda).values(values))).toEqual(mismatch);
  });

  async function evidence() {
    const offer = await makeOffer();
    const consent = await makeConsent(offer.id);
    const assignment = await makeAssignment();
    const addendum = only(
      await db.insert(agreementAddenda).values(addendumValues(consent)).returning(),
    );
    await db
      .insert(projectAssignmentTerms)
      .values({ assignmentId: assignment.id, consentId: consent.id, ...pay });
    return { offer, consent, assignment, addendum };
  }

  it.each(['origin', 'replica'] as const)(
    'refuses deletes and direct truncates in %s mode',
    async (mode) => {
      const { addendum, assignment } = await evidence();
      const run = (statement: SQL) =>
        rejectionOf(
          db.transaction(async (tx) => {
            if (mode === 'replica')
              await tx.execute(sql`SET LOCAL session_replication_role = replica`);
            await tx.execute(statement);
          }),
        );
      for (const [table, key, id] of [
        ['agreement_addenda', 'id', addendum.id],
        ['project_assignment_terms', 'assignment_id', assignment.id],
      ] as const) {
        const name = sql.identifier(table);
        expect(
          await run(sql`DELETE FROM public.${name} WHERE ${sql.identifier(key)} = ${id}`),
        ).toEqual({ code: '23001', constraint: `${table}_no_delete` });
        for (const cascade of [sql``, sql`CASCADE`]) {
          expect(await run(sql`TRUNCATE public.${name} ${cascade}`)).toEqual({
            code: '23001',
            constraint: `${table}_no_truncate`,
          });
        }
      }
      expect(await db.$count(agreementAddenda, eq(agreementAddenda.id, addendum.id))).toBe(1);
      expect(
        await db.$count(
          projectAssignmentTerms,
          eq(projectAssignmentTerms.assignmentId, assignment.id),
        ),
      ).toBe(1);
    },
  );

  it('survives TRUNCATE CASCADE from the evidence parents', async () => {
    const { offer, assignment } = await evidence();
    expect(await rejectionOf(db.execute(sql`TRUNCATE public.offers`))).toEqual({
      code: '0A000',
      constraint: null,
    });
    expect(await rejectionOf(db.execute(sql`TRUNCATE public.offers CASCADE`))).toEqual({
      code: '23001',
      constraint: 'agreement_addenda_no_truncate',
    });
    expect(await rejectionOf(db.execute(sql`TRUNCATE public.project_assignments CASCADE`))).toEqual(
      { code: '23001', constraint: 'project_assignment_terms_no_truncate' },
    );
    expect(await db.$count(offers, eq(offers.id, offer.id))).toBe(1);
    expect(await db.$count(projectAssignments, eq(projectAssignments.id, assignment.id))).toBe(1);
  });
});

describe('messages and private reasons', () => {
  it('can edit draft text and send it, then can only clear it', async () => {
    const offer = await makeOffer({
      status: 'draft',
      sentAt: null,
      respondedAt: null,
      message: 'Draft',
    });
    const update = (values: Partial<typeof offers.$inferInsert>) =>
      db.update(offers).set(values).where(eq(offers.id, offer.id));
    await update({ message: 'Edited draft' });
    await update({ status: 'sent', sentAt: new Date(), message: 'Final message' });
    await update({ message: 'Final message' });
    expect(await rejectionOf(update({ message: 'Replacement' }))).toEqual(frozen);
    await update({ message: null });
    expect(await rejectionOf(update({ message: 'Restored' }))).toEqual(frozen);
  });

  it('can only clear an invitation message, even while pending', async () => {
    const invitation = await makeInvitation({ message: 'Invitation' });
    const update = (message: string | null) =>
      db
        .update(projectInvitations)
        .set({ message })
        .where(eq(projectInvitations.id, invitation.id));
    await update(invitation.message);
    expect(await rejectionOf(update('Replacement'))).toEqual(frozen);
    await update(null);
    expect(await rejectionOf(update('Restored'))).toEqual(frozen);
  });

  it.each(['origin', 'replica'] as const)(
    'keeps waivers: refuses deletes and truncates in %s mode',
    async (mode) => {
      const step = await makeStep();
      await db.insert(stepWaivers).values({ applicationStepId: step.id, waivedBy: ops, reason });
      const run = (statement: SQL) =>
        rejectionOf(
          db.transaction(async (tx) => {
            if (mode === 'replica')
              await tx.execute(sql`SET LOCAL session_replication_role = replica`);
            await tx.execute(statement);
          }),
        );
      expect(
        await run(sql`DELETE FROM public.step_waivers WHERE application_step_id = ${step.id}`),
      ).toEqual({ code: '23001', constraint: 'step_waivers_no_delete' });
      for (const cascade of [sql``, sql`CASCADE`]) {
        expect(await run(sql`TRUNCATE public.step_waivers ${cascade}`)).toEqual({
          code: '23001',
          constraint: 'step_waivers_no_truncate',
        });
      }
      expect(await db.$count(stepWaivers, eq(stepWaivers.applicationStepId, step.id))).toBe(1);
    },
  );

  const reasonNeedsErasure = { code: '23001', constraint: 'step_waivers_reason_erasure_only' };

  it('freezes each waiver field, and only erasure can clear its reason', async () => {
    const step = await makeStep();
    const other = await makeUser(db, 'expert');
    const otherApp = await makeApplication(db, other.id, (await makeJob(db, ops)).id);
    const otherStep = await makeStep(otherApp);
    await db.insert(stepWaivers).values({ applicationStepId: step.id, waivedBy: ops, reason });
    const update = (values: Partial<typeof stepWaivers.$inferInsert>) =>
      db.update(stepWaivers).set(values).where(eq(stepWaivers.applicationStepId, step.id));
    const read = async () =>
      only(await db.select().from(stepWaivers).where(eq(stepWaivers.applicationStepId, step.id)));
    const saved = await read();
    for (const change of [
      { applicationStepId: otherStep.id },
      { waivedBy: other.id },
      { waivedAt: expiresAt },
      { reason: 'A different private reason' },
      { reason: null, waivedAt: expiresAt },
    ]) {
      expect(await rejectionOf(update(change))).toEqual(frozen);
      expect(
        await rejectionOf(
          db.transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL session_replication_role = replica`);
            await tx
              .update(stepWaivers)
              .set(change)
              .where(eq(stepWaivers.applicationStepId, step.id));
          }),
        ),
      ).toEqual(frozen);
    }
    expect(
      await rejectionOf(
        db
          .update(applications)
          .set({ expertId: other.id })
          .where(eq(applications.id, application.id)),
      ),
    ).toEqual(ownerFrozen);

    const clears = [
      () => update({ reason: null }),
      () =>
        db.execute(sql`
          MERGE INTO public.step_waivers w USING (VALUES (${step.id}::uuid)) AS source (id)
          ON w.application_step_id = source.id WHEN MATCHED THEN UPDATE SET reason = NULL
        `),
      () =>
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL session_replication_role = replica`);
          await tx
            .update(stepWaivers)
            .set({ reason: null })
            .where(eq(stepWaivers.applicationStepId, step.id));
        }),
    ];
    for (const clear of clears) expect(await rejectionOf(clear())).toEqual(reasonNeedsErasure);
    // Another expert's erasure, or one that rolls back, does not allow it.
    await db.transaction((tx) => eraseExpertPersonalData(tx, other.id, { actorUserId: ops }));
    for (const clear of clears) expect(await rejectionOf(clear())).toEqual(reasonNeedsErasure);
    const rollback = new Error('Discard the erasure');
    await db
      .transaction(async (tx) => {
        await erase(tx, { stepId: step.id });
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
    for (const clear of clears) expect(await rejectionOf(clear())).toEqual(reasonNeedsErasure);
    expect(await read()).toEqual(saved);

    await db.transaction((tx) => erase(tx, { stepId: step.id }));
    expect(await read()).toEqual({ ...saved, reason: null });
    // The next erasure can clear it again, but the reason can never come back.
    await db.transaction((tx) => erase(tx, { stepId: step.id }));
    expect(await rejectionOf(update({ reason }))).toEqual(frozen);
    expect(await read()).toEqual({ ...saved, reason: null });
  });

  it.each([
    ['step_waivers', 'step_waivers_no_truncate'],
    ['application_decision_requests', 'application_decision_requests_no_truncate'],
  ] as const)('keeps %s when a parent is truncated', async (table, constraint) => {
    const rollback = new Error('Discard the disabled triggers');
    await db
      .transaction(async (tx) => {
        // Other tables refuse this truncate too. In this transaction only, turn
        // off every other truncate guard, so that this one has to refuse.
        const others = await tx.execute<{ table: string; name: string }>(sql`
          SELECT c.relname AS "table", t.tgname AS name
          FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND NOT t.tgisinternal
            AND (t.tgtype & 32) <> 0 AND t.tgname <> ${constraint}
        `);
        expect(others.length).toBeGreaterThan(0);
        for (const other of others) {
          await tx.execute(
            sql`ALTER TABLE public.${sql.identifier(other.table)} DISABLE TRIGGER ${sql.identifier(other.name)}`,
          );
        }
        for (const parent of ['applications', 'users']) {
          expect(
            await rejectionOf(
              tx.transaction(async (savepoint) => {
                await savepoint.execute(sql`TRUNCATE public.${sql.identifier(parent)} CASCADE`);
              }),
            ),
            table,
          ).toEqual({ code: '23001', constraint });
        }
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
  });
});

describe('links and their owners', () => {
  it('refuses exact legacy text after the consent writer releases the offer lock', async () => {
    const { id: offerId } = await makeOffer();
    expect(
      await race(
        (tx) => tx.insert(projectConsents).values(consentValues({ offerId })),
        (tx) => tx.insert(agreementAddenda).values({ ...textValues(), offerId }),
      ),
    ).toEqual(mismatch);
    expect(await db.$count(agreementAddenda, eq(agreementAddenda.offerId, offerId))).toBe(0);
  });

  it('allows consent after the legacy text writer releases the offer lock', async () => {
    const { id: offerId } = await makeOffer();
    expect(
      await race(
        (tx) => tx.insert(agreementAddenda).values({ ...textValues(), offerId }),
        (tx) => tx.insert(projectConsents).values(consentValues({ offerId })),
      ),
    ).toBe('succeeded');
    expect(await db.$count(projectConsents, eq(projectConsents.offerId, offerId))).toBe(1);
  });

  it('waits on the user first when two agreement writers follow the lock order', async () => {
    const { id: offerId } = await makeOffer({ projectId: null });
    const write = async (tx: Tx) => {
      await lockExpertsForPersonalData(tx, [expert]);
      await tx.insert(agreementAddenda).values({ ...textValues(), offerId });
    };
    expect(await race(write, write)).toBe('succeeded');
    expect(await db.$count(agreementAddenda, eq(agreementAddenda.offerId, offerId))).toBe(2);
  });

  it('retries if an offer moves while the agreement writer waits on it', async () => {
    const draft = await makeOffer({ status: 'draft', sentAt: null, respondedAt: null });
    const other = await makeUser(db, 'expert');
    const moved = await makeApplication(db, other.id, (await makeJob(db, ops, project)).id);
    expect(
      await race(
        (tx) =>
          tx
            .update(offers)
            .set({ ...offerValues(), applicationId: moved.id })
            .where(eq(offers.id, draft.id)),
        (tx) => tx.insert(projectConsents).values(consentValues({ offerId: draft.id })),
      ),
    ).toEqual({ code: '40001', constraint: 'pipeline_offer_moved' });
  });

  const ownerCases = [
    {
      name: 'contract',
      async prepare() {
        const row = only(
          await db
            .insert(contracts)
            .values(await contractValues(expert))
            .returning(),
        );
        return {
          link: (tx: Tx) =>
            tx.insert(providerOperations).values({
              ...operationValues(),
              kind: 'contract',
              contractId: row.id,
            }),
          move: (tx: Tx, expertId: string) =>
            tx.update(contracts).set({ expertId }).where(eq(contracts.id, row.id)),
        };
      },
    },
    {
      name: 'identity check',
      async prepare() {
        const row = only(
          await db.insert(identityVerifications).values(identityValues(expert)).returning(),
        );
        return {
          link: (tx: Tx) =>
            tx.insert(providerOperations).values({
              ...operationValues(),
              identityVerificationId: row.id,
            }),
          move: (tx: Tx, expertId: string) =>
            tx
              .update(identityVerifications)
              .set({ expertId })
              .where(eq(identityVerifications.id, row.id)),
        };
      },
    },
    {
      name: 'assignment',
      async prepare() {
        const row = await makeAssignment();
        const consent = await makeConsent((await makeOffer()).id);
        return {
          link: (tx: Tx) =>
            tx.insert(projectAssignmentTerms).values({
              ...pay,
              assignmentId: row.id,
              consentId: consent.id,
            }),
          move: (tx: Tx, expertId: string) =>
            tx
              .update(projectAssignments)
              .set({ expertId })
              .where(eq(projectAssignments.id, row.id)),
        };
      },
    },
  ];

  describe.each(ownerCases)('$name', ({ prepare }) => {
    it.each(['link', 'move'] as const)(
      'serializes on the parent row with the %s first',
      async (first) => {
        const other = await makeUser(db, 'expert');
        const { link, move } = await prepare();
        const moving = (tx: Tx) => move(tx, other.id);
        const outcome = first === 'link' ? await race(link, moving) : await race(moving, link);
        expect(outcome).toEqual(first === 'link' ? ownerFrozen : mismatch);
      },
    );

    it.each(['repeatable read', 'serializable'] as const)(
      'refuses an owner move at %s',
      async (isolationLevel) => {
        const other = await makeUser(db, 'expert');
        const { move } = await prepare();
        expect(
          await rejectionOf(
            db.transaction(
              async (tx) => {
                await move(tx, other.id);
              },
              { isolationLevel },
            ),
          ),
        ).toEqual({ code: '25000', constraint: 'pipeline_linked_owner_read_committed' });
      },
    );
  });

  it.each([reason, null])(
    'keeps the waiver with its expert when the waiver is saved first (%s)',
    async (privateReason) => {
      const step = await makeStep();
      const other = await makeUser(db, 'expert');
      expect(
        await race(
          (tx) =>
            tx
              .insert(stepWaivers)
              .values({ applicationStepId: step.id, waivedBy: ops, reason: privateReason }),
          (tx) =>
            tx
              .update(applications)
              .set({ expertId: other.id })
              .where(eq(applications.id, application.id)),
        ),
      ).toEqual(ownerFrozen);
    },
  );

  it('checks both provider links on update and permits a valid link', async () => {
    const other = await makeUser(db, 'expert');
    const theirs = only(
      await db.insert(identityVerifications).values(identityValues(other.id)).returning(),
    );
    const mine = only(
      await db.insert(identityVerifications).values(identityValues(expert)).returning(),
    );
    const theirContract = only(
      await db
        .insert(contracts)
        .values(await contractValues(other.id))
        .returning(),
    );
    const myContract = only(
      await db
        .insert(contracts)
        .values(await contractValues(expert))
        .returning(),
    );
    const rows = await db
      .insert(providerOperations)
      .values([
        operationValues(),
        { ...operationValues(), kind: 'contract', contractId: myContract.id },
      ])
      .returning();
    const [identity, contract] = rows;
    if (identity === undefined || contract === undefined) throw new Error('Missing operations');
    const bind = (id: string, values: Partial<typeof providerOperations.$inferInsert>) =>
      db.update(providerOperations).set(values).where(eq(providerOperations.id, id));
    expect(await rejectionOf(bind(identity.id, { identityVerificationId: theirs.id }))).toEqual(
      mismatch,
    );
    expect(await rejectionOf(bind(contract.id, { contractId: theirContract.id }))).toEqual(
      mismatch,
    );
    await bind(identity.id, { identityVerificationId: mine.id });
  });

  it('checks both replacements on insert and update', async () => {
    const old = await makeOffer({ status: 'withdrawn' });
    const draft = await makeOffer({ status: 'draft', sentAt: null, respondedAt: null });
    const different = await makeOffer({
      projectId: (await makeProject(db, ops)).id,
      status: 'withdrawn',
    });
    // An application can have only one live offer, and the draft is live.
    const next = await makeOffer({ status: 'withdrawn' });
    const insert = (oldOfferId: string, newOfferId: string) =>
      db.insert(offerSupersessions).values({ oldOfferId, newOfferId, createdBy: ops });
    for (const invalid of [draft.id, different.id]) {
      expect(await rejectionOf(insert(old.id, invalid))).toEqual(mismatch);
      expect(await rejectionOf(insert(invalid, next.id))).toEqual(mismatch);
    }
    await insert(old.id, next.id);
    for (const change of [{ newOfferId: draft.id }, { oldOfferId: different.id }]) {
      expect(
        await rejectionOf(
          db
            .update(offerSupersessions)
            .set(change)
            .where(eq(offerSupersessions.oldOfferId, old.id)),
        ),
      ).toEqual(mismatch);
    }
  });
});

describe('missing parents', () => {
  // The probe pauses only if the writer gets past its BEFORE checks. A missing
  // parent is committed in that window, so a check that defers to the FK fails
  // this test even if the FK would normally report the same constraint.
  async function missingBeforeForeignKey(
    table: string,
    parent: (tx: Tx) => Promise<unknown>,
    link: (tx: Tx) => Promise<unknown>,
    constraint: string,
  ) {
    const creator = await openTransaction(db);
    const writer = await openTransaction(db);
    const gate = await openTransaction(db);
    try {
      await gate.tx.execute(sql`SELECT pg_advisory_xact_lock(251, 12)`);
      await writer.tx.execute(sql`
        CREATE FUNCTION public.pipeline_test_pause() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(251, 12);
          RETURN NEW;
        END
        $$
      `);
      await writer.tx.execute(sql`
        CREATE TRIGGER zz_pipeline_test_pause BEFORE INSERT ON public.${sql.identifier(table)}
        FOR EACH ROW EXECUTE FUNCTION public.pipeline_test_pause()
      `);
      await parent(creator.tx);
      const outcome = rejectionOrSuccess(link(writer.tx));
      const observed = await settledOrBlocked(outcome, db, writer.pid, gate.pid);
      await creator.commit();
      await gate.commit();
      expect(await outcome).toEqual(missing(constraint));
      expect(observed).toBe('settled');
    } finally {
      await gate.rollback();
      await creator.rollback();
      await writer.rollback();
    }
  }

  it.each(['consent', 'addendum'] as const)(
    'refuses an invitation that becomes visible after the %s link check',
    async (kind) => {
      const id = newId();
      const insertInvitation = (tx: Tx) =>
        tx.insert(projectInvitations).values({ id, ...invitationValues() });
      if (kind === 'consent') {
        await missingBeforeForeignKey(
          'project_consents',
          insertInvitation,
          (tx) =>
            tx
              .insert(projectConsents)
              .values({ ...consentValues({ invitationId: id }), rateMinor: 1 }),
          'project_consents_invitation_fk',
        );
      } else {
        await missingBeforeForeignKey(
          'agreement_addenda',
          insertInvitation,
          (tx) =>
            tx.insert(agreementAddenda).values({
              ...textValues(),
              ...counters,
              projectId: project,
              invitationId: id,
              consentId: newId(),
            }),
          'agreement_addenda_invitation_fk',
        );
      }
    },
  );

  it('refuses an offer that becomes visible after the addendum link check', async () => {
    const id = newId();
    await missingBeforeForeignKey(
      'agreement_addenda',
      (tx) => tx.insert(offers).values({ ...offerValues(), id }),
      (tx) =>
        tx.insert(agreementAddenda).values({ ...textValues(), offerId: id, acceptedAt: expiresAt }),
      'agreement_addenda_offer_fk',
    );
  });

  it.each(['addendum', 'assignment terms'] as const)(
    'refuses consent that becomes visible after the %s link check',
    async (kind) => {
      const { id: offerId } = await makeOffer();
      const id = newId();
      const insertConsent = (tx: Tx) =>
        tx.insert(projectConsents).values({ ...consentValues({ offerId }), id });
      if (kind === 'addendum') {
        await missingBeforeForeignKey(
          'agreement_addenda',
          insertConsent,
          (tx) =>
            tx.insert(agreementAddenda).values({
              ...textValues(),
              ...counters,
              projectId: project,
              offerId,
              consentId: id,
              consentGeneration: 2,
            }),
          'agreement_addenda_consent_fk',
        );
      } else {
        const assignment = await makeAssignment();
        await missingBeforeForeignKey(
          'project_assignment_terms',
          insertConsent,
          (tx) =>
            tx
              .insert(projectAssignmentTerms)
              .values({ ...pay, assignmentId: assignment.id, consentId: id, rateMinor: 1 }),
          'project_assignment_terms_consent_fk',
        );
      }
    },
  );

  it.each(['old', 'new'] as const)(
    'refuses a %s replacement offer that becomes visible after the link check',
    async (side) => {
      const existing = await makeOffer({ status: 'withdrawn' });
      const id = newId();
      const oldOfferId = side === 'old' ? id : existing.id;
      const newOfferId = side === 'new' ? id : existing.id;
      await missingBeforeForeignKey(
        'offer_supersessions',
        (tx) => tx.insert(offers).values({ ...offerValues(), id, projectId: null }),
        (tx) => tx.insert(offerSupersessions).values({ oldOfferId, newOfferId, createdBy: ops }),
        `offer_supersessions_${side}_offer_fk`,
      );
    },
  );

  it('refuses a replacement that was invisible when the offer lock scan began', async () => {
    const old = await makeOffer({ status: 'withdrawn' });
    const nextId = newId();
    const holder = await openTransaction(db);
    const creator = await openTransaction(db);
    const writer = await openTransaction(db);
    try {
      await holder.tx.execute(
        sql`SELECT id FROM public.offers WHERE id = ${old.id} FOR NO KEY UPDATE`,
      );
      await creator.tx.insert(offers).values({ ...offerValues(), id: nextId });
      const outcome = rejectionOrSuccess(
        writer.tx
          .insert(offerSupersessions)
          .values({
            oldOfferId: old.id,
            newOfferId: nextId,
            createdBy: ops,
          })
          .execute(),
      );
      expect(await settledOrBlocked(outcome, db, writer.pid, holder.pid)).toBe('blocked');
      await creator.commit();
      await holder.commit();
      expect(await outcome).toEqual(missing('offer_supersessions_new_offer_fk'));
      expect(await db.$count(offerSupersessions, eq(offerSupersessions.oldOfferId, old.id))).toBe(
        0,
      );
    } finally {
      await holder.rollback();
      await creator.rollback();
      await writer.rollback();
    }
  });

  it.each(['contract', 'identity'] as const)(
    'refuses a %s that becomes visible after the provider link check',
    async (kind) => {
      const other = await makeUser(db, 'expert');
      const id = newId();
      if (kind === 'contract') {
        const values = await contractValues(other.id);
        await missingBeforeForeignKey(
          'provider_operations',
          (tx) => tx.insert(contracts).values({ ...values, id }),
          (tx) =>
            tx.insert(providerOperations).values({ ...operationValues(), kind, contractId: id }),
          'provider_operations_contract_fk',
        );
      } else {
        await missingBeforeForeignKey(
          'provider_operations',
          (tx) => tx.insert(identityVerifications).values({ ...identityValues(other.id), id }),
          (tx) =>
            tx
              .insert(providerOperations)
              .values({ ...operationValues(), identityVerificationId: id }),
          'provider_operations_identity_fk',
        );
      }
    },
  );

  it.each([null, reason])(
    'refuses an assignment that becomes visible after the terms check (%s)',
    async (overTargetReason) => {
      const saved = await makeConsent((await makeOffer()).id);
      const other = await makeUser(db, 'expert');
      const id = newId();
      await missingBeforeForeignKey(
        'project_assignment_terms',
        (tx) =>
          tx
            .insert(projectAssignments)
            .values({ id, projectId: project, expertId: other.id, assignedBy: ops }),
        (tx) =>
          tx
            .insert(projectAssignmentTerms)
            .values({ ...pay, assignmentId: id, consentId: saved.id, overTargetReason }),
        'project_assignment_terms_assignment_fk',
      );
    },
  );

  it.each([null, reason])(
    'refuses a step that becomes visible after the waiver check (%s)',
    async (privateReason) => {
      const jobStep = await makeJobStep(db, application.jobId, 1, 'cv');
      const id = newId();
      await missingBeforeForeignKey(
        'step_waivers',
        (tx) =>
          tx.execute(sql`INSERT INTO public.application_steps (id, application_id, job_id, job_step_id)
        VALUES (${id}, ${application.id}, ${application.jobId}, ${jobStep.id})`),
        (tx) =>
          tx
            .insert(stepWaivers)
            .values({ applicationStepId: id, waivedBy: ops, reason: privateReason }),
        'step_waivers_application_step_fk',
      );
    },
  );
});

describe('updates and multi-row writes', () => {
  it('freezes the invitation and consent identities, terms and counters', async () => {
    const invitation = await makeInvitation();
    const consent = only(
      await db
        .insert(projectConsents)
        .values(consentValues({ invitationId: invitation.id }))
        .returning(),
    );
    const otherProject = (await makeProject(db, ops)).id;
    const otherExpert = (await makeUser(db, 'expert')).id;
    const otherDate = new Date('2098-01-02T00:00:00Z');
    const common = [
      { id: newId() },
      { projectId: otherProject },
      { expertId: otherExpert },
      { rateMinor: 1 },
      { currency: 'USD' },
      { hoursPerWeek: 12 },
      { startsOn: '2027-01-01' },
    ] as const;
    for (const change of [...common, { rateUnit: 'day' as const }, { expiresAt: otherDate }]) {
      expect(
        await rejectionOf(
          db.update(projectInvitations).set(change).where(eq(projectInvitations.id, invitation.id)),
        ),
      ).toEqual(frozen);
    }
    for (const change of [
      ...common,
      { offerId: (await makeOffer()).id },
      { invitationId: newId() },
      { consentGeneration: 2 },
      { requirementsRevision: 2 },
      { acceptedAt: otherDate },
    ]) {
      expect(
        await rejectionOf(
          db.update(projectConsents).set(change).where(eq(projectConsents.id, consent.id)),
        ),
      ).toEqual(frozen);
    }
  });

  it('freezes all saved addendum and assignment terms, allowing only redaction', async () => {
    const offer = await makeOffer();
    const consent = await makeConsent(offer.id);
    const assignment = await makeAssignment();
    const addendum = only(
      await db.insert(agreementAddenda).values(addendumValues(consent)).returning(),
    );
    await db.insert(projectAssignmentTerms).values({
      ...pay,
      assignmentId: assignment.id,
      consentId: consent.id,
      overTargetReason: reason,
    });
    const updateAddendum = (values: Partial<typeof agreementAddenda.$inferInsert>) =>
      db.update(agreementAddenda).set(values).where(eq(agreementAddenda.id, addendum.id));
    for (const change of [
      { id: newId() },
      { expertId: newId() },
      { offerId: newId() },
      { invitationId: newId() },
      { consentId: newId() },
      { projectId: newId() },
      { requirementsRevision: 2 },
      { consentGeneration: 2 },
      { testAssessmentIds: [newId()] },
      { acceptedAt: expiresAt },
      { createdAt: expiresAt },
    ])
      expect(await rejectionOf(updateAddendum(change))).toEqual(frozen);

    const updateTerms = (values: Partial<typeof projectAssignmentTerms.$inferInsert>) =>
      db
        .update(projectAssignmentTerms)
        .set(values)
        .where(eq(projectAssignmentTerms.assignmentId, assignment.id));
    for (const change of [
      { assignmentId: newId() },
      { consentId: newId() },
      { rateMinor: 1 },
      { currency: 'USD' },
      { rateUnit: 'day' as const },
      { hoursPerWeek: 12 },
      { startsOn: '2027-01-01' },
      { createdAt: expiresAt },
      { overTargetReason: 'A different private reason' },
    ])
      expect(await rejectionOf(updateTerms(change))).toEqual(frozen);
    await updateTerms({ overTargetReason: null });
    expect(await rejectionOf(updateTerms({ overTargetReason: reason }))).toEqual(frozen);
  });

  it('rolls back earlier rows when one bulk insert row fails', async () => {
    const { id: offerId } = await makeOffer({ projectId: null });
    const values = { ...textValues(), offerId };
    expect(
      await rejectionOf(
        db.insert(agreementAddenda).values([values, { ...values, termsText: null }]),
      ),
    ).toEqual({ code: '23514', constraint: 'agreement_addenda_text_required' });
    expect(await db.$count(agreementAddenda, eq(agreementAddenda.offerId, offerId))).toBe(0);
  });

  it('checks both the insert and update sides of an upsert', async () => {
    const { id: offerId } = await makeOffer({ projectId: null });
    const existing = only(
      await db
        .insert(agreementAddenda)
        .values({ ...textValues(), offerId })
        .returning(),
    );
    const values = { ...textValues(), offerId, id: existing.id };
    expect(
      await rejectionOf(
        db
          .insert(agreementAddenda)
          .values({ ...values, termsText: null })
          .onConflictDoNothing({ target: agreementAddenda.id }),
      ),
    ).toEqual({ code: '23514', constraint: 'agreement_addenda_text_required' });
    expect(
      await rejectionOf(
        db
          .insert(agreementAddenda)
          .values(values)
          .onConflictDoUpdate({ target: agreementAddenda.id, set: { termsText: 'Replacement' } }),
      ),
    ).toEqual(frozen);
    expect(
      only(await db.select().from(agreementAddenda).where(eq(agreementAddenda.id, existing.id)))
        .termsText,
    ).toBe(existing.termsText);
  });
});

describe('record IDs', () => {
  const idFrozen = { code: '23001', constraint: 'record_id_frozen' };
  const tables = [
    'applications',
    'application_steps',
    'contracts',
    'identity_verifications',
    'project_assignments',
  ] as const;
  type Table = (typeof tables)[number];

  /** A row in this table, and a saved record that refers to it by ID. */
  async function makeRow(table: Table): Promise<{ id: string; link: () => Promise<unknown> }> {
    switch (table) {
      case 'applications':
        return {
          id: application.id,
          link: () =>
            db.insert(applicationDecisionRequests).values({
              actorId: ops,
              requestId: newId(),
              applicationId: application.id,
              decision: 'pass',
              expectedStatus: 'submitted',
              reviewVersion: `v1:${'a'.repeat(64)}`,
              waiverUsed: false,
            }),
        };
      case 'application_steps': {
        const { id } = await makeStep();
        return {
          id,
          link: () =>
            db.insert(stepWaivers).values({ applicationStepId: id, waivedBy: ops, reason }),
        };
      }
      case 'contracts': {
        const { id } = only(
          await db
            .insert(contracts)
            .values(await contractValues(expert))
            .returning(),
        );
        return {
          id,
          link: () =>
            db
              .insert(providerOperations)
              .values({ ...operationValues(), kind: 'contract', contractId: id }),
        };
      }
      case 'identity_verifications': {
        const { id } = only(
          await db.insert(identityVerifications).values(identityValues(expert)).returning(),
        );
        return {
          id,
          link: () =>
            db
              .insert(providerOperations)
              .values({ ...operationValues(), identityVerificationId: id }),
        };
      }
      case 'project_assignments': {
        const { id } = await makeAssignment();
        return {
          id,
          link: async () => {
            const consent = await makeConsent((await makeOffer()).id);
            await db
              .insert(projectAssignmentTerms)
              .values({ assignmentId: id, consentId: consent.id, ...pay });
          },
        };
      }
    }
  }

  const inMode = (mode: 'origin' | 'replica', statement: SQL) =>
    rejectionOf(
      db.transaction(async (tx) => {
        if (mode === 'replica') await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(statement);
      }),
    );
  const readRow = async (table: Table, id: string) =>
    only(await db.execute(sql`SELECT * FROM public.${sql.identifier(table)} WHERE id = ${id}`));

  describe.each(tables)('%s', (table) => {
    const name = sql.identifier(table);

    it.each([
      ['origin', false],
      ['origin', true],
      ['replica', false],
      ['replica', true],
    ] as const)('never change in %s mode (linked: %s)', async (mode, linked) => {
      const { id, link } = await makeRow(table);
      if (linked) await link();
      const before = await readRow(table, id);
      for (const statement of [
        sql`UPDATE public.${name} SET id = ${newId()}::uuid WHERE id = ${id}`,
        // The row trigger also refuses a change made by an upsert or MERGE.
        sql`
          INSERT INTO public.${name} SELECT * FROM public.${name} WHERE id = ${id}
          ON CONFLICT (id) DO UPDATE SET id = ${newId()}::uuid
        `,
        sql`
          MERGE INTO public.${name} r USING (VALUES (${id}::uuid)) AS source (id)
          ON r.id = source.id WHEN MATCHED THEN UPDATE SET id = ${newId()}::uuid
        `,
      ]) {
        expect(await inMode(mode, statement)).toEqual(idFrozen);
      }
      expect(await readRow(table, id)).toEqual(before);
    });

    it('can be saved again with the same ID', async () => {
      const { id, link } = await makeRow(table);
      await link();
      await db.execute(sql`UPDATE public.${name} SET id = id WHERE id = ${id}`);
      expect(await readRow(table, id)).toMatchObject({ id });
    });
  });

  it('refuses a statement that would change several rows, and keeps them all', async () => {
    const other = await makeUser(db, 'expert');
    const second = await makeApplication(db, other.id, (await makeJob(db, ops, project)).id);
    const ids = [application.id, second.id];
    expect(
      await inMode(
        'origin',
        sql`UPDATE public.applications SET id = gen_random_uuid() WHERE id IN (${ids[0]}, ${ids[1]})`,
      ),
    ).toEqual(idFrozen);
    expect(await db.$count(applications, inArray(applications.id, ids))).toBe(2);
  });

  /** An erased expert with no application for this job, so either swap could work. */
  async function makeErased() {
    const other = await makeUser(db, 'expert');
    await db.transaction((tx) => eraseExpertPersonalData(tx, other.id, { actorUserId: ops }));
    return other.id;
  }

  it.each(['request', 'waiver'] as const)(
    'refuses a swap that would give an application with a %s to an erased expert',
    async (kind) => {
      const step = await makeStep();
      if (kind === 'request') await (await makeRow('applications')).link();
      else
        await db.insert(stepWaivers).values({ applicationStepId: step.id, waivedBy: ops, reason });
      const erasedExpert = await makeErased();
      const before = await readRow('applications', application.id);
      for (const mode of ['origin', 'replica'] as const) {
        expect(
          await inMode(
            mode,
            sql`
              WITH moved AS (
                UPDATE public.applications SET id = ${newId()}::uuid
                WHERE id = ${application.id} RETURNING job_id
              )
              INSERT INTO public.applications (id, expert_id, job_id)
              SELECT ${application.id}::uuid, ${erasedExpert}::uuid, job_id FROM moved
            `,
          ),
        ).toEqual(idFrozen);
      }
      expect(await readRow('applications', application.id)).toEqual(before);
      expect(await db.$count(applications, eq(applications.expertId, erasedExpert))).toBe(0);
    },
  );

  it('refuses a swap that would give a waived step to an erased expert', async () => {
    const { id: stepId } = await makeStep();
    await db.insert(stepWaivers).values({ applicationStepId: stepId, waivedBy: ops, reason });
    const other = await makeUser(db, 'expert');
    const theirs = await makeApplication(db, other.id, application.jobId);
    await db.transaction((tx) => eraseExpertPersonalData(tx, other.id, { actorUserId: ops }));
    const before = await readRow('application_steps', stepId);
    for (const mode of ['origin', 'replica'] as const) {
      expect(
        await inMode(
          mode,
          sql`
            WITH moved AS (
              UPDATE public.application_steps SET id = ${newId()}::uuid
              WHERE id = ${stepId} RETURNING job_id, job_step_id
            )
            INSERT INTO public.application_steps (id, application_id, job_id, job_step_id)
            SELECT ${stepId}::uuid, ${theirs.id}::uuid, job_id, job_step_id FROM moved
          `,
        ),
      ).toEqual(idFrozen);
    }
    expect(await readRow('application_steps', stepId)).toEqual(before);
  });
});

describe('user IDs', () => {
  const idFrozen = { code: '23001', constraint: 'record_id_frozen' };
  const inMode = (mode: 'origin' | 'replica', statement: SQL) =>
    rejectionOf(
      db.transaction(async (tx) => {
        if (mode === 'replica') await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(statement);
      }),
    );
  const readUsers = (ids: string[]) =>
    db.select().from(users).where(inArray(users.id, ids)).orderBy(asc(users.id));

  it.each([
    ['origin', 'unlinked'],
    ['origin', 'linked'],
    ['replica', 'unlinked'],
    ['replica', 'linked'],
  ] as const)('never change in %s mode (%s)', async (mode, kind) => {
    const bare = (await makeUser(db, 'expert')).id;
    // A new user always has a profile, so remove it from the unlinked one.
    if (kind === 'unlinked')
      await db.execute(sql`DELETE FROM public.expert_profiles WHERE user_id = ${bare}`);
    const id = kind === 'linked' ? expert : bare;
    const before = await readUsers([id]);
    for (const statement of [
      sql`UPDATE public.users SET id = ${newId()}::uuid WHERE id = ${id}`,
      // `email_normalized` is generated, so list the columns to insert.
      sql`
        INSERT INTO public.users (id, email, password_hash, role, full_name)
        SELECT id, email, password_hash, role, full_name FROM public.users WHERE id = ${id}
        ON CONFLICT (id) DO UPDATE SET id = ${newId()}::uuid
      `,
      sql`
        MERGE INTO public.users u USING (VALUES (${id}::uuid)) AS source (id)
        ON u.id = source.id WHEN MATCHED THEN UPDATE SET id = ${newId()}::uuid
      `,
    ]) {
      expect(await inMode(mode, statement)).toEqual(idFrozen);
    }
    expect(await readUsers([id])).toEqual(before);
    await db.execute(sql`UPDATE public.users SET id = id WHERE id = ${id}`);
  });

  it('refuses a statement that would change several users, and keeps them all', async () => {
    const ids = [(await makeUser(db, 'expert')).id, (await makeUser(db, 'expert')).id];
    await db.execute(
      sql`DELETE FROM public.expert_profiles WHERE user_id IN (${ids[0]}, ${ids[1]})`,
    );
    const before = await readUsers(ids);
    expect(
      await inMode(
        'origin',
        sql`UPDATE public.users SET id = gen_random_uuid() WHERE id IN (${ids[0]}, ${ids[1]})`,
      ),
    ).toEqual(idFrozen);
    expect(await readUsers(ids)).toEqual(before);
  });

  it.each(['origin', 'replica'] as const)(
    'refuses a swap that would make a live expert look erased, in %s mode',
    async (mode) => {
      const step = await makeStep();
      await db.insert(stepWaivers).values({ applicationStepId: step.id, waivedBy: ops, reason });
      const requestId = newId();
      const reviewVersion = `v1:${'a'.repeat(64)}`;
      await db.insert(applicationDecisionRequests).values({
        actorId: ops,
        requestId,
        applicationId: application.id,
        decision: 'pass',
        expectedStatus: 'submitted',
        reviewVersion,
        waiverUsed: true,
      });
      // Nothing refers to the second user, so no foreign key can stop the swap.
      const other = (await makeUser(db, 'expert')).id;
      await db.execute(sql`DELETE FROM public.expert_profiles WHERE user_id = ${other}`);
      await db.execute(sql`UPDATE public.users SET anonymized_at = now() WHERE id = ${other}`);
      const before = await readUsers([expert, other]);
      const clear = async () => [
        await rejectionOf(
          db
            .update(stepWaivers)
            .set({ reason: null })
            .where(eq(stepWaivers.applicationStepId, step.id)),
        ),
        await rejectionOf(
          db
            .update(applicationDecisionRequests)
            .set({ reviewVersion: null })
            .where(eq(applicationDecisionRequests.requestId, requestId)),
        ),
      ];
      const refused = [
        { code: '23001', constraint: 'step_waivers_reason_erasure_only' },
        { code: '23001', constraint: 'application_decision_requests_frozen' },
      ];
      expect(await clear()).toEqual(refused);
      expect(
        await inMode(
          mode,
          sql`
            WITH moved AS (
              UPDATE public.users SET id = ${newId()}::uuid WHERE id = ${expert} RETURNING id
            )
            UPDATE public.users u SET id = ${expert}::uuid FROM moved WHERE u.id = ${other}
          `,
        ),
      ).toEqual(idFrozen);
      expect(await readUsers([expert, other])).toEqual(before);
      expect(await clear()).toEqual(refused);
      expect(
        only(await db.select().from(stepWaivers).where(eq(stepWaivers.applicationStepId, step.id)))
          .reason,
      ).toBe(reason);
      expect(
        only(
          await db
            .select()
            .from(applicationDecisionRequests)
            .where(eq(applicationDecisionRequests.requestId, requestId)),
        ).reviewVersion,
      ).toBe(reviewVersion);
    },
  );
});

interface ScrubRows {
  invitationId?: string;
  addendumId?: string;
  stepId?: string;
  assignmentId?: string;
  requestId?: string;
}

function erase(tx: Tx, rows: ScrubRows = {}) {
  return eraseExpertPersonalData(
    tx,
    expert,
    { actorUserId: ops },
    {
      async eraseModuleData(tx) {
        if (rows.invitationId !== undefined) {
          await tx
            .update(projectInvitations)
            .set({ message: null })
            .where(eq(projectInvitations.id, rows.invitationId));
        }
        if (rows.addendumId !== undefined) {
          await tx
            .update(agreementAddenda)
            .set({ termsText: null })
            .where(eq(agreementAddenda.id, rows.addendumId));
        }
        if (rows.stepId !== undefined) {
          await tx
            .update(stepWaivers)
            .set({ reason: null })
            .where(eq(stepWaivers.applicationStepId, rows.stepId));
        }
        if (rows.assignmentId !== undefined) {
          await tx
            .update(projectAssignmentTerms)
            .set({ overTargetReason: null })
            .where(eq(projectAssignmentTerms.assignmentId, rows.assignmentId));
        }
        if (rows.requestId !== undefined) {
          await tx
            .update(applicationDecisionRequests)
            .set({ reviewVersion: null })
            .where(eq(applicationDecisionRequests.requestId, rows.requestId));
        }
      },
    },
  );
}

describe('saved decision requests', () => {
  const reviewVersion = `v1:${'a'.repeat(64)}`;
  const requestFrozen = { code: '23001', constraint: 'application_decision_requests_frozen' };
  type NewRequest = typeof applicationDecisionRequests.$inferInsert;
  const requestValues = (overrides: Partial<NewRequest> = {}): NewRequest => ({
    actorId: ops,
    requestId: newId(),
    applicationId: application.id,
    decision: 'pass',
    expectedStatus: 'submitted',
    reviewVersion,
    waiverUsed: false,
    ...overrides,
  });
  const makeRequest = async (overrides: Partial<NewRequest> = {}) =>
    only(await db.insert(applicationDecisionRequests).values(requestValues(overrides)).returning());
  const readRequest = async (requestId: string) =>
    only(
      await db
        .select()
        .from(applicationDecisionRequests)
        .where(eq(applicationDecisionRequests.requestId, requestId)),
    );
  const otherExpert = async () => {
    const other = await makeUser(db, 'expert');
    return {
      other,
      theirs: await makeApplication(db, other.id, (await makeJob(db, ops, project)).id),
    };
  };

  it('checks each saved value', async () => {
    const check = (name: string) => ({
      code: '23514',
      constraint: `application_decision_requests_${name}`,
    });
    const cases: [Partial<NewRequest>, { code: string; constraint: string }][] = [
      [{ reviewVersion: null }, check('version_required')],
      [{ reviewVersion: `v0:${'a'.repeat(64)}` }, check('review_version_check')],
      [{ reviewVersion: `v1:${'A'.repeat(64)}` }, check('review_version_check')],
      [{ reviewVersion: `v1:${'a'.repeat(63)}` }, check('review_version_check')],
      [{ decision: 'hold' as never }, check('decision_check')],
      [{ expectedStatus: 'passed' }, check('expected_status_check')],
      [{ decision: 'decline', expectedStatus: 'ready' }, check('expected_status_check')],
      [{ decision: 'decline', waiverUsed: true }, check('waiver_check')],
      [{ applicationId: newId() }, missing('application_decision_requests_application_fk')],
      [{ actorId: newId() }, missing('application_decision_requests_actor_fk')],
    ];
    for (const [override, expected] of cases) {
      expect(await rejectionOf(makeRequest(override))).toEqual(expected);
    }
    for (const expectedStatus of ['submitted', 'in_assessment'] as const) {
      await makeRequest({ expectedStatus, waiverUsed: true });
    }
    for (const expectedStatus of [
      'submitted',
      'in_assessment',
      'passed',
      'offered',
      'onboarding',
    ] as const) {
      await makeRequest({ decision: 'decline', expectedStatus });
    }
  });

  it('keeps request IDs separate for each ops user', async () => {
    const { requestId } = await makeRequest();
    const otherOps = (await makeUser(db, 'ops')).id;
    await makeRequest({ requestId, actorId: otherOps });
    // The uuid type ignores letter case, so this is the same ID.
    expect(await rejectionOf(makeRequest({ requestId: requestId.toUpperCase() }))).toEqual({
      code: '23505',
      constraint: 'application_decision_requests_pk',
    });
  });

  it.each(['commit', 'rollback'] as const)(
    'makes the same ID for another expert wait until the first writer ends with a %s',
    async (ending) => {
      const { theirs } = await otherExpert();
      const first = requestValues();
      const holder = await openTransaction(db);
      const waiter = await openTransaction(db);
      try {
        await holder.tx.insert(applicationDecisionRequests).values(first);
        const inserting = waiter.tx
          .insert(applicationDecisionRequests)
          .values({ ...first, applicationId: theirs.id })
          .onConflictDoNothing()
          .returning()
          .execute();
        expect(await settledOrBlocked(inserting, db, waiter.pid, holder.pid)).toBe('blocked');
        await holder[ending]();
        expect(await inserting).toHaveLength(ending === 'commit' ? 0 : 1);
        // A new statement sees the row that caused the conflict.
        const saved = only(
          await waiter.tx
            .select()
            .from(applicationDecisionRequests)
            .where(eq(applicationDecisionRequests.requestId, first.requestId)),
        );
        expect(saved.applicationId).toBe(ending === 'commit' ? application.id : theirs.id);
      } finally {
        await holder.rollback();
        await waiter.rollback();
      }
    },
  );

  it.each(['origin', 'replica'] as const)(
    'refuses changes, deletes, truncates and a missing version in %s mode',
    async (mode) => {
      const saved = await makeRequest({ decision: 'decline' });
      const { theirs } = await otherExpert();
      const otherOps = (await makeUser(db, 'ops')).id;
      const run = (write: (tx: Tx) => Promise<unknown>) =>
        rejectionOf(
          db.transaction(async (tx) => {
            if (mode === 'replica')
              await tx.execute(sql`SET LOCAL session_replication_role = replica`);
            await write(tx);
          }),
        );
      const changes: Partial<NewRequest>[] = [
        { actorId: otherOps },
        { requestId: newId() },
        { applicationId: theirs.id },
        { decision: 'pass' },
        { expectedStatus: 'in_assessment' },
        { waiverUsed: true },
        { createdAt: expiresAt },
        { reviewVersion: `v2:${'b'.repeat(64)}` },
        { reviewVersion: null },
      ];
      for (const change of changes) {
        expect(
          await run((tx) =>
            tx
              .update(applicationDecisionRequests)
              .set(change)
              .where(eq(applicationDecisionRequests.requestId, saved.requestId)),
          ),
        ).toEqual(requestFrozen);
      }
      expect(
        await run((tx) =>
          tx
            .delete(applicationDecisionRequests)
            .where(eq(applicationDecisionRequests.requestId, saved.requestId)),
        ),
      ).toEqual({ code: '23001', constraint: 'application_decision_requests_no_delete' });
      for (const cascade of [sql``, sql`CASCADE`]) {
        expect(
          await run((tx) =>
            tx.execute(sql`TRUNCATE public.application_decision_requests ${cascade}`),
          ),
        ).toEqual({ code: '23001', constraint: 'application_decision_requests_no_truncate' });
      }
      expect(
        await run((tx) =>
          tx
            .insert(applicationDecisionRequests)
            .values(requestValues({ reviewVersion: null }))
            .execute(),
        ),
      ).toEqual({
        code: '23514',
        constraint: 'application_decision_requests_version_required',
      });
      expect(await readRequest(saved.requestId)).toEqual(saved);
    },
  );

  it.each(['request', 'move'] as const)(
    'keeps the request with its expert when the %s goes first',
    async (first) => {
      const { other } = await otherExpert();
      const save = (tx: Tx) => tx.insert(applicationDecisionRequests).values(requestValues());
      const move = (tx: Tx) =>
        tx
          .update(applications)
          .set({ expertId: other.id })
          .where(eq(applications.id, application.id));
      const outcome = first === 'request' ? await race(save, move) : await race(move, save);
      expect(outcome).toEqual(
        first === 'request'
          ? ownerFrozen
          : { code: '40001', constraint: 'application_decision_requests_owner_moved' },
      );
    },
  );

  it('only lets erasure clear the version, and can repeat that safely', async () => {
    const saved = await makeRequest();
    const update = (change: Partial<NewRequest>) =>
      db
        .update(applicationDecisionRequests)
        .set(change)
        .where(eq(applicationDecisionRequests.requestId, saved.requestId));
    await db.transaction((tx) => erase(tx));
    expect(await rejectionOf(update({ reviewVersion: null, waiverUsed: true }))).toEqual(
      requestFrozen,
    );
    expect(await rejectionOf(update({ reviewVersion: `v2:${'b'.repeat(64)}` }))).toEqual(
      requestFrozen,
    );
    await db.transaction((tx) => erase(tx, { requestId: saved.requestId }));
    await db.transaction((tx) => erase(tx, { requestId: saved.requestId }));
    expect(await readRequest(saved.requestId)).toEqual({ ...saved, reviewVersion: null });
    expect(await rejectionOf(update({ reviewVersion }))).toEqual(requestFrozen);
    // Even an exact repeat is refused, before the conflict is checked.
    expect(
      await rejectionOf(
        db
          .insert(applicationDecisionRequests)
          .values({ ...saved, reviewVersion })
          .onConflictDoNothing(),
      ),
    ).toEqual(erased);
  });

  it('does not let another expert’s erasure clear the version', async () => {
    const saved = await makeRequest();
    const { other } = await otherExpert();
    await db.transaction((tx) => eraseExpertPersonalData(tx, other.id, { actorUserId: ops }));
    const clear = db
      .update(applicationDecisionRequests)
      .set({ reviewVersion: null })
      .where(eq(applicationDecisionRequests.requestId, saved.requestId));
    expect(await rejectionOf(clear)).toEqual(requestFrozen);
    expect(await readRequest(saved.requestId)).toEqual(saved);
  });

  it('refuses the same changes through an upsert or MERGE', async () => {
    const saved = await makeRequest();
    const upsert = db
      .insert(applicationDecisionRequests)
      .values(saved)
      .onConflictDoUpdate({
        target: [applicationDecisionRequests.actorId, applicationDecisionRequests.requestId],
        set: { waiverUsed: true },
      });
    expect(await rejectionOf(upsert)).toEqual(requestFrozen);
    for (const action of [
      sql`UPDATE SET review_version = NULL`,
      sql`UPDATE SET waiver_used = true`,
    ]) {
      const merge = db.execute(sql`
        MERGE INTO public.application_decision_requests r
        USING (VALUES (${saved.requestId}::uuid)) AS source (request_id)
        ON r.request_id = source.request_id
        WHEN MATCHED THEN ${action}
      `);
      expect(await rejectionOf(merge)).toEqual(requestFrozen);
    }
    expect(await readRequest(saved.requestId)).toEqual(saved);
  });

  it('keeps the version when the erasure that cleared it rolls back', async () => {
    const saved = await makeRequest();
    const rollback = new Error('Discard the erasure');
    await db
      .transaction(async (tx) => {
        // First roll back to a savepoint, then roll back the whole transaction.
        await tx
          .transaction(async (savepoint) => {
            await erase(savepoint, { requestId: saved.requestId });
            throw rollback;
          })
          .catch((error: unknown) => {
            if (error !== rollback) throw error;
          });
        expect(
          await rejectionOf(
            tx.transaction(async (savepoint) => {
              await savepoint
                .update(applicationDecisionRequests)
                .set({ reviewVersion: null })
                .where(eq(applicationDecisionRequests.requestId, saved.requestId));
            }),
          ),
        ).toEqual(requestFrozen);
        await erase(tx, { requestId: saved.requestId });
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
    expect(await readRequest(saved.requestId)).toEqual(saved);
  });

  it('refuses a request for an erased expert in replica mode', async () => {
    await db.transaction((tx) => erase(tx));
    expect(
      await rejectionOf(
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL session_replication_role = replica`);
          await tx.insert(applicationDecisionRequests).values(requestValues());
        }),
      ),
    ).toEqual(erased);
  });

  it('clears the version in the first erasure, after the decision it waited for', async () => {
    const values = requestValues();
    expect(
      await race(
        async (tx) => {
          await lockExpertsForPersonalData(tx, [expert], [ops]);
          await tx.insert(applicationDecisionRequests).values(values);
        },
        (tx) => erase(tx, { requestId: values.requestId }),
      ),
    ).toBe('succeeded');
    expect((await readRequest(values.requestId)).reviewVersion).toBeNull();
  });

  it('refuses a request that waited for erasure', async () => {
    const values = requestValues();
    expect(
      await race(
        (tx) => erase(tx),
        (tx) => tx.insert(applicationDecisionRequests).values(values),
      ),
    ).toEqual(erased);
    expect(
      await db.$count(
        applicationDecisionRequests,
        eq(applicationDecisionRequests.requestId, values.requestId),
      ),
    ).toBe(0);
  });

  it('retries a request whose snapshot is older than the erasure', async () => {
    const older = await openTransaction(db, { isolationLevel: 'repeatable read' });
    try {
      await db.transaction((tx) => erase(tx));
      expect(
        await rejectionOf(older.tx.insert(applicationDecisionRequests).values(requestValues())),
      ).toEqual({ code: '40001', constraint: null });
    } finally {
      await older.rollback();
    }
  });
});

describe('erasure', () => {
  it.each(['waiver', 'assignment terms'] as const)(
    'scrubs a %s reason committed while erasure waits',
    async (kind) => {
      async function prepare() {
        if (kind === 'waiver') {
          const step = await makeStep();
          return {
            rows: { stepId: step.id },
            write: (tx: Tx) =>
              tx.insert(stepWaivers).values({ applicationStepId: step.id, waivedBy: ops, reason }),
            read: async () =>
              only(
                await db
                  .select()
                  .from(stepWaivers)
                  .where(eq(stepWaivers.applicationStepId, step.id)),
              ).reason,
          };
        }
        const assignment = await makeAssignment();
        const consent = await makeConsent((await makeOffer()).id);
        return {
          rows: { assignmentId: assignment.id },
          write: (tx: Tx) =>
            tx.insert(projectAssignmentTerms).values({
              ...pay,
              assignmentId: assignment.id,
              consentId: consent.id,
              overTargetReason: reason,
            }),
          read: async () =>
            only(
              await db
                .select()
                .from(projectAssignmentTerms)
                .where(eq(projectAssignmentTerms.assignmentId, assignment.id)),
            ).overTargetReason,
        };
      }
      const earlier = await prepare();
      expect(
        await race(
          async (tx) => {
            await lockExpertsForPersonalData(tx, [expert], [ops]);
            await earlier.write(tx);
          },
          (tx) => erase(tx, earlier.rows),
        ),
      ).toBe('succeeded');
      expect(await earlier.read()).toBeNull();
    },
  );

  it.each(['waiver', 'assignment terms'] as const)(
    'refuses a new %s reason if erasure takes the user lock first',
    async (kind) => {
      if (kind === 'waiver') {
        const step = await makeStep();
        expect(
          await race(
            (tx) => erase(tx, { stepId: step.id }),
            (tx) =>
              tx.insert(stepWaivers).values({ applicationStepId: step.id, waivedBy: ops, reason }),
          ),
        ).toEqual(erased);
      } else {
        const assignment = await makeAssignment();
        const consent = await makeConsent((await makeOffer()).id);
        expect(
          await race(
            (tx) => erase(tx, { assignmentId: assignment.id }),
            (tx) =>
              tx.insert(projectAssignmentTerms).values({
                ...pay,
                assignmentId: assignment.id,
                consentId: consent.id,
                overTargetReason: reason,
              }),
          ),
        ).toEqual(erased);
      }
    },
  );

  it('preserves erasure checks on existing provider work and draft offers', async () => {
    const offer = await makeOffer({
      status: 'draft',
      sentAt: null,
      respondedAt: null,
      message: 'Draft',
    });
    const operation = only(
      await db.insert(providerOperations).values(operationValues()).returning(),
    );
    await db.transaction((tx) => erase(tx));
    expect(
      await rejectionOf(
        db.update(offers).set({ message: 'Late message' }).where(eq(offers.id, offer.id)),
      ),
    ).toEqual(erased);
    expect(
      await rejectionOf(
        db
          .update(providerOperations)
          .set({
            state: 'rejected',
            endedAt: expiresAt,
            reopenedAt: expiresAt,
            reopenedBy: ops,
            reopenReason: reason,
          })
          .where(eq(providerOperations.id, operation.id)),
      ),
    ).toEqual(erased);
    expect(
      await rejectionOf(
        db
          .update(providerOperations)
          .set({ state: 'open', url: 'https://provider.example/check' })
          .where(eq(providerOperations.id, operation.id)),
      ),
    ).toEqual(erased);
    const verification = only(
      await db.select().from(providerOperations).where(eq(providerOperations.id, operation.id)),
    );
    expect(verification.reopenReason).toBeNull();
  });

  it('lets the documented app and eraser roles write and scrub while retaining evidence', async () => {
    const step = await makeStep();
    const assignment = await makeAssignment();
    const contract = only(
      await db
        .insert(contracts)
        .values(await contractValues(expert))
        .returning(),
    );
    const identity = only(
      await db.insert(identityVerifications).values(identityValues(expert)).returning(),
    );
    const rollback = new Error('Discard temporary roles and grants');
    await db
      .transaction(async (tx) => {
        const app = sql.identifier(`pipeline_app_${newId().replaceAll('-', '')}`);
        const eraser = sql.identifier(`pipeline_eraser_${newId().replaceAll('-', '')}`);
        for (const role of [app, eraser]) {
          await tx.execute(sql`CREATE ROLE ${role} NOLOGIN`);
          await tx.execute(sql`GRANT USAGE ON SCHEMA public TO ${role}`);
          await tx.execute(
            sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`,
          );
          await tx.execute(
            sql`REVOKE UPDATE, DELETE, TRUNCATE ON public.events, public.expert_cv_attachments, public.fake_operations FROM ${role}`,
          );
          await tx.execute(sql`
            REVOKE TRUNCATE ON public.files, public.contracts, public.assessment_attempts FROM ${role}
          `);
          await tx.execute(sql`REVOKE DELETE ON public.assessment_attempts FROM ${role}`);
          await tx.execute(sql`
            REVOKE UPDATE, DELETE, TRUNCATE ON public.assessment_attempt_grants,
              public.assessment_result_baselines FROM ${role}
          `);
          await tx.execute(sql`REVOKE DELETE, TRUNCATE ON public.upload_objects FROM ${role}`);
          await tx.execute(sql`
            REVOKE DELETE, TRUNCATE ON public.agreement_addenda, public.project_assignment_terms,
              public.step_waivers FROM ${role}
          `);
          await tx.execute(sql`
            REVOKE UPDATE, DELETE, TRUNCATE ON public.application_decision_requests FROM ${role}
          `);
        }
        await tx.execute(
          sql`GRANT UPDATE (review_version) ON public.application_decision_requests TO ${eraser}`,
        );
        await tx.execute(sql`GRANT UPDATE (id) ON public.assessment_result_baselines TO ${app}`);
        await tx.execute(sql`REVOKE UPDATE ON public.users FROM ${app}`);
        await tx.execute(
          sql`GRANT UPDATE (email, password_hash, full_name, status, updated_at) ON public.users TO ${app}`,
        );
        await tx.execute(
          sql`GRANT UPDATE (reason, input_hash) ON public.assessment_attempt_grants TO ${eraser}`,
        );
        await tx.execute(
          sql`GRANT EXECUTE ON FUNCTION public.clear_signed_contract_personal_data(uuid, uuid[]) TO ${eraser}`,
        );

        await tx.execute(sql`SET LOCAL ROLE ${app}`);
        await lockExpertsForPersonalData(tx, [expert], [ops]);
        const offer = only(
          await tx
            .insert(offers)
            .values({ ...offerValues(), message: 'Offer message' })
            .returning(),
        );
        const invitation = only(
          await tx
            .insert(projectInvitations)
            .values({ ...invitationValues(), message: 'Invitation message' })
            .returning(),
        );
        const consent = only(
          await tx
            .insert(projectConsents)
            .values(consentValues({ offerId: offer.id }))
            .returning(),
        );
        const addendum = only(
          await tx.insert(agreementAddenda).values(addendumValues(consent)).returning(),
        );
        await tx.insert(stepWaivers).values({ applicationStepId: step.id, waivedBy: ops, reason });
        await tx.insert(projectAssignmentTerms).values({
          assignmentId: assignment.id,
          consentId: consent.id,
          ...pay,
          overTargetReason: reason,
        });
        const request = only(
          await tx
            .insert(applicationDecisionRequests)
            .values({
              actorId: ops,
              requestId: newId(),
              applicationId: application.id,
              decision: 'pass',
              expectedStatus: 'submitted',
              reviewVersion: `v1:${'a'.repeat(64)}`,
              waiverUsed: true,
            })
            .returning(),
        );
        for (const role of [app, eraser]) {
          await tx.execute(sql`SET LOCAL ROLE ${role}`);
          expect(
            await rejectionOf(
              tx.transaction(async (savepoint) => {
                await savepoint
                  .update(applicationDecisionRequests)
                  .set({ reviewVersion: null })
                  .where(eq(applicationDecisionRequests.requestId, request.requestId));
              }),
            ),
            // The app has no right to change it. The eraser can reach the
            // trigger, which refuses because the expert is not erased yet.
          ).toEqual(
            role === app
              ? { code: '42501', constraint: null }
              : { code: '23001', constraint: 'application_decision_requests_frozen' },
          );
          // The app has no right to change a user's ID. The eraser can, so only
          // the trigger stops it.
          expect(
            await rejectionOf(
              tx.transaction(async (savepoint) => {
                await savepoint.execute(
                  sql`UPDATE public.users SET id = ${newId()}::uuid WHERE id = ${expert}`,
                );
              }),
            ),
          ).toEqual(
            role === app
              ? { code: '42501', constraint: null }
              : { code: '23001', constraint: 'record_id_frozen' },
          );
          // Both roles may update these tables, so only the trigger stops them
          // from changing an ID.
          for (const [table, id] of [
            ['applications', application.id],
            ['application_steps', step.id],
            ['contracts', contract.id],
            ['identity_verifications', identity.id],
            ['project_assignments', assignment.id],
          ] as const) {
            expect(
              await rejectionOf(
                tx.transaction(async (savepoint) => {
                  await savepoint.execute(
                    sql`UPDATE public.${sql.identifier(table)} SET id = ${newId()}::uuid WHERE id = ${id}`,
                  );
                }),
              ),
              table,
            ).toEqual({ code: '23001', constraint: 'record_id_frozen' });
          }
          // The delete triggers have their own tests, which run as the owner.
          for (const [table, key, id] of [
            ['agreement_addenda', 'id', addendum.id],
            ['project_assignment_terms', 'assignment_id', assignment.id],
            ['step_waivers', 'application_step_id', step.id],
            ['application_decision_requests', 'request_id', request.requestId],
          ] as const) {
            const name = sql.identifier(table);
            for (const statement of [
              sql`DELETE FROM public.${name} WHERE ${sql.identifier(key)} = ${id}`,
              sql`TRUNCATE public.${name} CASCADE`,
            ]) {
              expect(
                await rejectionOf(
                  tx.transaction(async (savepoint) => {
                    await savepoint.execute(statement);
                  }),
                ),
              ).toEqual({ code: '42501', constraint: null });
            }
          }
        }

        await erase(tx, {
          invitationId: invitation.id,
          addendumId: addendum.id,
          stepId: step.id,
          assignmentId: assignment.id,
          requestId: request.requestId,
        });
        expect(
          only(
            await tx
              .select()
              .from(applicationDecisionRequests)
              .where(eq(applicationDecisionRequests.requestId, request.requestId)),
          ).reviewVersion,
        ).toBeNull();
        expect(
          only(await tx.select().from(offers).where(eq(offers.id, offer.id))).message,
        ).toBeNull();
        expect(
          only(
            await tx
              .select()
              .from(projectInvitations)
              .where(eq(projectInvitations.id, invitation.id)),
          ).message,
        ).toBeNull();
        expect(
          only(await tx.select().from(agreementAddenda).where(eq(agreementAddenda.id, addendum.id)))
            .termsText,
        ).toBeNull();
        expect(
          only(
            await tx.select().from(stepWaivers).where(eq(stepWaivers.applicationStepId, step.id)),
          ).reason,
        ).toBeNull();
        expect(
          only(
            await tx
              .select()
              .from(projectAssignmentTerms)
              .where(eq(projectAssignmentTerms.assignmentId, assignment.id)),
          ).overTargetReason,
        ).toBeNull();
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
  });
});

it('upgrades a pre-pipeline database and preserves historical listings, results and evidence', async () => {
  const scratch = await createScratchDatabase(loadTestEnv().DATABASE_URL);
  const upgraded = createDb(scratch.url, { max: 1 });
  try {
    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
    ) as {
      entries: { tag: string }[];
    };
    const pipelineIndex = journal.entries.findIndex(({ tag }) => tag === pipelineTag);
    expect(pipelineIndex).toBeGreaterThan(0);
    const guardIndex = journal.entries.findLastIndex(
      ({ tag }, index) =>
        index > pipelineIndex &&
        readFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), 'utf8').includes(
          'CREATE FUNCTION public.require_agreement_addendum_text()',
        ),
    );
    const followup = journal.entries[guardIndex];
    if (followup === undefined)
      throw new Error('Generate and install the pipeline guard migration first');
    const beforePipeline = migrationsUpTo(pipelineTag, { inclusive: false });
    expect(await runMigrations(upgraded, { migrationsFolder: beforePipeline })).toHaveLength(
      pipelineIndex,
    );

    const oldOps = await makeUser(upgraded, 'ops');
    const oldExpert = await makeUser(upgraded, 'expert');
    // This database intentionally predates fields in today's Drizzle schema.
    const oldProject = { id: newId() };
    const oldJob = { id: newId() };
    await upgraded.execute(sql`INSERT INTO public.projects (id, name, created_by)
      VALUES (${oldProject.id}, 'Atlas', ${oldOps.id})`);
    await upgraded.execute(sql`INSERT INTO public.jobs (id, project_id, title, description, created_by)
      VALUES (${oldJob.id}, ${oldProject.id}, 'Data engineer', 'Build pipelines.', ${oldOps.id})`);
    const oldApplication = await makeApplication(upgraded, oldExpert.id, oldJob.id);
    const oldOfferId = newId();
    const evergreenOfferId = newId();
    await upgraded.execute(sql`
      UPDATE public.jobs SET rate_min_minor = 2000, rate_max_minor = 4000, rate_currency = 'GBP',
        rate_unit = 'hour' WHERE id = ${oldJob.id}
    `);
    await upgraded.execute(sql`
      INSERT INTO public.expert_step_results (id, expert_id, kind, status, source_application_id)
      VALUES (${newId()}, ${oldExpert.id}, 'cv', 'passed', ${oldApplication.id})
    `);
    await upgraded.insert(offers).values({
      ...offerValues(),
      id: oldOfferId,
      applicationId: oldApplication.id,
      projectId: oldProject.id,
      createdBy: oldOps.id,
    });
    await upgraded.insert(offers).values({
      ...offerValues(),
      id: evergreenOfferId,
      applicationId: oldApplication.id,
      projectId: null,
      createdBy: oldOps.id,
      status: 'withdrawn',
    });
    const oldRows = await readTableContents(upgraded);
    expect(
      await runMigrations(upgraded, { migrationsFolder: migrationsUpTo(pipelineTag) }),
    ).toHaveLength(1);
    const afterPipeline = await readTableContents(upgraded);
    assertContentsPreserved(
      oldRows,
      new Map([...afterPipeline].filter(([table]) => oldRows.has(table))),
    );

    // The approved migration allowed erased text and historical timestamps that
    // differ from responded_at. The follow-up must leave both rows in place.
    await upgraded.insert(agreementAddenda).values([
      {
        expertId: oldExpert.id,
        offerId: evergreenOfferId,
        termsText: null,
        acceptedAt: new Date(acceptedAt),
      },
      {
        expertId: oldExpert.id,
        offerId: oldOfferId,
        termsText: 'Historical terms',
        acceptedAt: new Date(acceptedAt),
      },
    ]);
    const withEvidence = await readTableContents(upgraded);
    expect(
      await runMigrations(upgraded, { migrationsFolder: migrationsUpTo(followup.tag) }),
    ).toHaveLength(guardIndex - pipelineIndex);
    // Every earlier table must still be there, with every row unchanged. This is
    // the full list of tables added since, and each one must start empty. Add a
    // table here only with the migration that creates it.
    const addedTables = [
      // 20261201141057_assessment_delivery, which landed after the pipeline tables.
      'assessment_adjustments',
      'assessment_attempt_actions',
      'assessment_attempt_delivery',
      'assessment_decisions',
      'assessment_recovery_progress',
      'assessment_start_receipts',
      // 20261201164830_talent_tables.
      'credential_reviews',
      'cv_parses',
      'cv_work_grants',
      'profile_fields',
      'profile_suggestions',
      'project_match_rules',
      'talent_profiles',
      'talent_sweep_positions',
      // 20261202021714_application_decision_requests.
      'application_decision_requests',
    ];
    const afterGuards = await readTableContents(upgraded);
    const added = [...afterGuards].filter(([table]) => !withEvidence.has(table));
    expect(added.map(([table, { rows }]) => [table, rows.size]).sort()).toEqual(
      addedTables.map((table) => [table, 0]).sort(),
    );
    assertContentsPreserved(
      withEvidence,
      new Map([...afterGuards].filter(([table]) => withEvidence.has(table))),
    );
    expect(
      await rejectionOf(
        upgraded.execute(sql`DELETE FROM public.agreement_addenda WHERE offer_id = ${oldOfferId}`),
      ),
    ).toEqual({ code: '23001', constraint: 'agreement_addenda_no_delete' });
  } finally {
    await upgraded.$client.end();
    await scratch.drop();
  }
});
