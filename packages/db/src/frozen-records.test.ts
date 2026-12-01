import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import {
  applicationSteps,
  applications,
  contractTemplateVersions,
  contracts,
  expertProfiles,
  files,
  type NewContract,
} from './schema/index.js';
import { openTransaction, settledOrBlocked, untilBlocked } from './testing/concurrency.js';
import {
  SQLSTATE,
  makeApplication,
  makeApplicationStep,
  makeContractTemplate,
  makeJob,
  makeJobStep,
  makeUser,
  rejectionOf,
  type Rejection,
} from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

/*
 * Findings 3 (contracts), 4, 5 and 8 of the second review, and the
 * status clock: what may no longer change once it has been written.
 */

const FROZEN: Rejection = {
  code: SQLSTATE.restrictViolation,
  constraint: 'contracts_signed_frozen',
};
const ERASURE_ONLY: Rejection = {
  code: SQLSTATE.restrictViolation,
  constraint: 'contracts_signed_erasure_only',
};

let db: Db;
let observer: Db;

// A database of its own: these tests hold locks, and other files TRUNCATE.
let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url, { max: 4 });
  observer = createDb(database.url, { max: 2 });
});

afterAll(async () => {
  await db.$client.end();
  await observer.$client.end();
  await database.drop();
});

async function addFile(ownerUserId: string, kind: 'contract' | 'cv'): Promise<string> {
  const id = newId();
  await observer.insert(files).values({
    id,
    ownerUserId,
    kind,
    storageKey: `test/${id}.pdf`,
    contentType: 'application/pdf',
    sizeBytes: 1,
  });
  return id;
}

async function addContract(values: Partial<NewContract> = {}) {
  const ops = await makeUser(observer, 'ops');
  const expert = await makeUser(observer, 'expert');
  const { template, version } = await makeContractTemplate(observer, ops.id);
  const id = newId();
  await observer.insert(contracts).values({
    id,
    expertId: expert.id,
    templateId: template.id,
    templateVersionId: version.id,
    status: 'signed',
    signedAt: new Date(),
    signedSha256: 'a'.repeat(64),
    signerName: 'Test Person',
    signerIp: '203.0.113.9',
    mergeData: { legal_name: 'Test Person' },
    ...values,
  });
  return { id, expertId: expert.id, opsId: ops.id, template, version };
}

const readContract = async (id: string) => {
  const [row] = await observer.select().from(contracts).where(eq(contracts.id, id));
  return row;
};

describe('a contract needs a published template version that exists', () => {
  const NOT_PUBLISHED: Rejection = {
    code: SQLSTATE.checkViolation,
    constraint: 'contracts_published_template_version',
  };

  it('refuses a version that does not exist', async () => {
    const { expertId, template } = await addContract();

    const rejection = await rejectionOf(
      observer
        .insert(contracts)
        .values({ expertId, templateId: template.id, templateVersionId: newId() }),
    );

    expect(rejection).toEqual(NOT_PUBLISHED);
  });

  it('refuses a draft committed between the version check and the foreign key check', async () => {
    const { expertId, opsId, template, version } = await addContract();
    const draftId = newId();
    const row = { expertId, templateId: template.id, status: 'draft' as const };
    const drafter = await openTransaction(db);
    const gate = await openTransaction(db);
    const writer = await openTransaction(db);
    try {
      await drafter.tx.insert(contractTemplateVersions).values({
        id: draftId,
        templateId: template.id,
        version: 2,
        body: 'Draft.',
        createdBy: opsId,
      });
      // Same (expert, template) as the writer's row in contracts_one_open_idx.
      await gate.tx.insert(contracts).values({ ...row, templateVersionId: version.id });
      const rejection = rejectionOf(
        writer.tx
          .insert(contracts)
          .values({ ...row, templateVersionId: draftId })
          .execute(),
      );
      rejection.catch(() => {});
      await settledOrBlocked(rejection, observer, writer.pid, gate.pid);
      await drafter.commit();
      await gate.rollback();

      expect(await rejection).toEqual(NOT_PUBLISHED);
    } finally {
      await drafter.rollback();
      await gate.rollback();
      await writer.rollback();
    }
  });
});

describe('an application step stays where it was created', () => {
  const MOVED: Rejection = {
    code: SQLSTATE.restrictViolation,
    constraint: 'application_steps_identity_frozen',
  };

  async function setUp() {
    const ops = await makeUser(observer, 'ops');
    const expert = await makeUser(observer, 'expert');
    const other = await makeUser(observer, 'expert');
    const job = await makeJob(observer, ops.id);
    const otherJob = await makeJob(observer, ops.id);
    const cv = await makeJobStep(observer, job.id, 1, 'cv');
    const identity = await makeJobStep(observer, job.id, 2, 'identity');
    const otherCv = await makeJobStep(observer, otherJob.id, 1, 'cv');
    const application = await makeApplication(observer, expert.id, job.id);
    const sameJob = await makeApplication(observer, other.id, job.id);
    const elsewhere = await makeApplication(observer, expert.id, otherJob.id);
    const step = await makeApplicationStep(observer, application, cv.id);
    return { expert, application, sameJob, elsewhere, otherJob, identity, otherCv, step };
  }

  it('refuses to move a step to another job step, application or job', async () => {
    const { step, identity, sameJob, elsewhere, otherJob, otherCv } = await setUp();
    const move = (values: Partial<typeof applicationSteps.$inferInsert>) =>
      rejectionOf(
        observer.update(applicationSteps).set(values).where(eq(applicationSteps.id, step.id)),
      );

    // Each target is consistent, so no foreign key would have refused it.
    expect(await move({ jobStepId: identity.id })).toEqual(MOVED);
    expect(await move({ applicationId: sameJob.id })).toEqual(MOVED);
    expect(
      await move({ applicationId: elsewhere.id, jobId: otherJob.id, jobStepId: otherCv.id }),
    ).toEqual(MOVED);
  });

  it('still allows progress, same-value rewrites, the delete cascade and erasure', async () => {
    const { expert, step, application } = await setUp();

    const [passed] = await observer
      .update(applicationSteps)
      .set({
        status: 'passed',
        applicationId: step.applicationId,
        jobId: step.jobId,
        jobStepId: step.jobStepId,
      })
      .where(eq(applicationSteps.id, step.id))
      .returning();
    await db.transaction((tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }));
    const afterErasure = await observer.$count(applicationSteps, eq(applicationSteps.id, step.id));
    await observer.delete(applications).where(eq(applications.id, application.id));
    const afterDelete = await observer.$count(applicationSteps, eq(applicationSteps.id, step.id));

    expect(passed?.status).toBe('passed');
    expect([afterErasure, afterDelete]).toEqual([1, 0]);
  });
});

describe('a signed contract', () => {
  it('can be voided once, and never un-voided or re-dated', async () => {
    const { id } = await addContract();
    const where = eq(contracts.id, id);
    const change = (values: Partial<NewContract>) =>
      rejectionOf(observer.update(contracts).set(values).where(where));

    expect(await change({ voidedAt: new Date() })).toEqual(FROZEN);
    await observer
      .update(contracts)
      .set({ status: 'voided', voidedAt: new Date(), voidReason: 'Superseded.' })
      .where(where);

    expect(await change({ status: 'signed' })).toEqual(FROZEN);
    expect(await change({ status: 'signed', voidedAt: null })).toEqual(FROZEN);
    expect(await change({ voidedAt: new Date(0) })).toEqual(FROZEN);
    expect(await change({ voidReason: 'Rewritten.' })).toEqual(ERASURE_ONLY);
    expect((await readContract(id))?.status).toBe('voided');
  });

  it('refuses ordinary writers who replace or clear its personal data', async () => {
    const { id } = await addContract();
    const change = (values: Partial<NewContract>) =>
      rejectionOf(observer.update(contracts).set(values).where(eq(contracts.id, id)));

    expect(await change({ mergeData: { legal_name: 'Someone Else' } })).toEqual(ERASURE_ONLY);
    expect(await change({ signerName: 'Someone Else' })).toEqual(ERASURE_ONLY);
    expect(await change({ signerIp: '198.51.100.1' })).toEqual(ERASURE_ONLY);
    expect(await change({ mergeData: {}, signerName: null, signerIp: null })).toEqual(ERASURE_ONLY);
    expect((await readContract(id))?.signerName).toBe('Test Person');
  });

  it('lets erasure clear its personal data once the legal hold is lifted', async () => {
    const { id, expertId } = await addContract();

    await db.transaction((tx) => eraseExpertPersonalData(tx, expertId, { actorUserId: null }));
    const held = await readContract(id);
    await db.transaction((tx) =>
      eraseExpertPersonalData(tx, expertId, {
        actorUserId: null,
        keepSignedContracts: false,
        approvedSignedContractIds: [id],
      }),
    );
    const cleared = await readContract(id);

    expect(held?.signerName).toBe('Test Person');
    expect(cleared).toMatchObject({
      mergeData: {},
      signerName: null,
      signerIp: null,
      status: 'signed',
      signedSha256: 'a'.repeat(64),
    });
  });

  it('keeps the evidence of a held contract from ordinary writers even after erasure', async () => {
    const { id, expertId } = await addContract();
    await db.transaction((tx) => eraseExpertPersonalData(tx, expertId, { actorUserId: null }));

    const clear = await rejectionOf(
      observer.update(contracts).set({ signerName: null }).where(eq(contracts.id, id)),
    );

    expect(clear).toEqual(ERASURE_ONLY);
  });

  it('characterizes the prerequisite that the signer must already be erased', async () => {
    const { id, expertId } = await addContract();

    const rejection = await rejectionOf(
      observer.execute(
        sql`SELECT public.clear_signed_contract_personal_data(${expertId}::uuid, ARRAY[${id}::uuid])`,
      ),
    );

    expect(rejection).toEqual({
      code: SQLSTATE.prerequisiteState,
      constraint: 'contracts_signed_erasure_only',
    });
    expect((await readContract(id))?.signerName).toBe('Test Person');
  });

  it('refuses a forged erasure marker from the table owner even for an erased signer', async () => {
    const erased = await addContract();
    const active = await addContract();
    await db.transaction((tx) =>
      eraseExpertPersonalData(tx, erased.expertId, { actorUserId: null }),
    );
    const forge = (contract: typeof erased, values: Partial<NewContract>) =>
      rejectionOf(
        db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT set_config('aptura.erasing_expert', ${contract.expertId}, true)`,
          );
          await tx.update(contracts).set(values).where(eq(contracts.id, contract.id));
        }),
      );

    expect(await forge(active, { signerName: null })).toEqual(ERASURE_ONLY);
    expect(await forge(active, { signerName: 'Forged' })).toEqual(ERASURE_ONLY);
    const direct = await forge(erased, { signerName: null });
    expect((await readContract(erased.id))?.signerName).toBe('Test Person');
    expect(direct).toEqual(ERASURE_ONLY);
    expect(await forge(erased, { signerName: 'Forged' })).toEqual(ERASURE_ONLY);
    expect(await forge(erased, { mergeData: { legal_name: 'Forged' } })).toEqual(ERASURE_ONLY);
    expect(await forge(erased, { signedSha256: 'b'.repeat(64) })).toEqual(FROZEN);
  });

  it('persists the release without changing the caller’s session marker', async () => {
    const { id, expertId } = await addContract();

    const marker = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('aptura.erasing_expert', 'unrelated', true)`);
      await eraseExpertPersonalData(tx, expertId, {
        actorUserId: null,
        keepSignedContracts: false,
        approvedSignedContractIds: [id],
      });
      const [row] = await tx.execute<{ value: string | null }>(
        sql`SELECT current_setting('aptura.erasing_expert', true) AS value`,
      );
      return row?.value;
    });

    expect(await readContract(id)).toMatchObject({
      holdReleasedAt: expect.any(Date),
      signerName: null,
    });
    expect(marker).toBe('unrelated');
  });
});

describe('a linked file belongs to the same expert', () => {
  it('refuses a signed PDF that another user owns', async () => {
    const { id, expertId, opsId } = await addContract({ status: 'sent', signedAt: null });
    const foreign = await addFile(opsId, 'contract');
    const own = await addFile(expertId, 'contract');
    const attach = (signedFileId: string) =>
      observer.update(contracts).set({ signedFileId }).where(eq(contracts.id, id));

    expect(await rejectionOf(attach(foreign))).toEqual({
      code: SQLSTATE.foreignKeyViolation,
      constraint: 'contracts_signed_file_fk',
    });
    await attach(own);
    expect(
      await rejectionOf(
        observer.update(files).set({ ownerUserId: opsId }).where(eq(files.id, own)),
      ),
    ).toEqual({ code: SQLSTATE.foreignKeyViolation, constraint: 'contracts_signed_file_fk' });
    expect(await rejectionOf(observer.delete(files).where(eq(files.id, own)))).toEqual({
      code: SQLSTATE.foreignKeyViolation,
      constraint: 'contracts_signed_file_fk',
    });
  });

  it('characterizes the ownership rule for a PDF shared across signed contracts', async () => {
    const a = await addContract({ status: 'draft', signedAt: null });
    const b = await addContract({ status: 'draft', signedAt: null });
    const fileId = await addFile(a.expertId, 'contract');
    const sign = (id: string) =>
      observer
        .update(contracts)
        .set({ status: 'signed', signedAt: new Date(), signedFileId: fileId })
        .where(eq(contracts.id, id));
    await sign(a.id);
    expect(await rejectionOf(sign(b.id))).toEqual({
      code: SQLSTATE.foreignKeyViolation,
      constraint: 'contracts_signed_file_fk',
    });
    expect(await readContract(a.id)).toMatchObject({ signedFileId: fileId });
    expect(await readContract(b.id)).toMatchObject({ signedAt: null, signedFileId: null });
  });

  it('refuses a CV that another user owns, and deleting a CV only clears the link', async () => {
    const ops = await makeUser(observer, 'ops');
    const expert = await makeUser(observer, 'expert');
    const foreign = await addFile(ops.id, 'cv');
    const own = await addFile(expert.id, 'cv');
    const where = eq(expertProfiles.userId, expert.id);

    expect(
      await rejectionOf(observer.update(expertProfiles).set({ cvFileId: foreign }).where(where)),
    ).toEqual({
      code: SQLSTATE.foreignKeyViolation,
      constraint: 'expert_profiles_cv_file_fk',
    });
    await observer.update(expertProfiles).set({ cvFileId: own, headline: 'Kept' }).where(where);
    await observer.delete(files).where(eq(files.id, own));
    const [profile] = await observer.select().from(expertProfiles).where(where);

    expect(profile).toMatchObject({ userId: expert.id, cvFileId: null, headline: 'Kept' });
  });

  it('returns the signed PDF for purging once the legal hold is lifted', async () => {
    const { id, expertId } = await addContract({ status: 'sent', signedAt: null });
    const fileId = await addFile(expertId, 'contract');
    await observer
      .update(contracts)
      .set({ status: 'signed', signedAt: new Date(), signedFileId: fileId })
      .where(eq(contracts.id, id));

    const erase = (keepSignedContracts: boolean) =>
      db.transaction((tx) =>
        eraseExpertPersonalData(
          tx,
          expertId,
          keepSignedContracts
            ? { actorUserId: null }
            : {
                actorUserId: null,
                keepSignedContracts: false as const,
                approvedSignedContractIds: [id],
              },
        ),
      );
    const held = await erase(true);
    const lifted = await erase(false);

    expect(held.storageKeys).toEqual([]);
    expect(lifted.storageKeys).toEqual([`test/${fileId}.pdf`]);
  });
});

describe('status clock', () => {
  it('never moves backwards when an older transaction changes the status last', async () => {
    const ops = await makeUser(observer, 'ops');
    const expert = await makeUser(observer, 'expert');
    const job = await makeJob(observer, ops.id);
    const jobStep = await makeJobStep(observer, job.id, 1, 'cv');
    const application = await makeApplication(observer, expert.id, job.id);
    const step = await makeApplicationStep(observer, application, jobStep.id);
    const where = eq(applicationSteps.id, step.id);

    // now() in `older` is fixed here, before `newer` even starts.
    const older = await openTransaction(db);
    const newer = await openTransaction(db);
    try {
      await newer.tx.update(applicationSteps).set({ status: 'available' }).where(where);
      const late = older.tx
        .update(applicationSteps)
        .set({ status: 'in_progress' })
        .where(where)
        .execute();
      late.catch(() => {});
      await untilBlocked(observer, older.pid, newer.pid);
      await newer.commit();
      const [between] = await observer.execute<{ at: string }>(
        sql`SELECT status_changed_at::text AS at FROM application_steps WHERE id = ${step.id}`,
      );
      await late;
      await older.commit();
      const [row] = await observer.execute<{ status: string; forward: boolean }>(sql`
        SELECT status, status_changed_at > ${between?.at ?? ''}::timestamptz AS forward
        FROM application_steps WHERE id = ${step.id}
      `);

      expect({ ...row }).toEqual({ status: 'in_progress', forward: true });
    } finally {
      await older.rollback();
      await newer.rollback();
    }
  });
});
