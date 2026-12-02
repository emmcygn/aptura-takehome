import {
  applicationSteps,
  applications,
  assessmentAttempts,
  contracts,
  contractTemplates,
  identityVerifications,
  notifications,
  offers,
  users,
  type ApplicationStatus,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeContractTemplate,
  makeJob,
  makeJobStep,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { MSA_TEMPLATE_KEY } from '../../core/pipeline/proof.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import {
  classify,
  localDatabase,
  plainReason,
  BOARD_STAGES,
  readStuckBoard,
  wholeDays,
  type BoardRow,
} from './stuck-board.js';

const database = useTestDatabase();
let target: TestApp;
const NOW = new Date('2026-12-02T12:00:00.000Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

beforeAll(() => {
  target = createTestApp(database.db);
});
afterAll(() => target.app.close());

interface World {
  ops: { id: string; email: string };
  projectId: string;
  jobId: string;
  steps: { assessment: string; identity: string; contract: string };
  assessmentId: string;
  assessmentVersionId: string;
  templateId: string;
  versionId: string;
}
let world: World | undefined;

async function makeWorld(): Promise<World> {
  const { db } = database;
  const ops = await insertAccount(db, 'ops');
  const project = await makeProject(db, ops.id);
  const job = await makeJob(db, ops.id, project.id);
  const { assessment, version: quizVersion } = await makeAssessment(db, ops.id);
  const a = await makeJobStep(db, job.id, 1, 'assessment', assessment.id);
  const i = await makeJobStep(db, job.id, 2, 'identity');
  const c = await makeJobStep(db, job.id, 3, 'contract');
  const made = await makeContractTemplate(db, ops.id);
  await db
    .update(contractTemplates)
    .set({ key: MSA_TEMPLATE_KEY })
    .where(eq(contractTemplates.id, made.template.id));
  return {
    ops,
    projectId: project.id,
    jobId: job.id,
    steps: { assessment: a.id, identity: i.id, contract: c.id },
    assessmentId: assessment.id,
    assessmentVersionId: quizVersion.id,
    templateId: made.template.id,
    versionId: made.version.id,
  };
}

const theWorld = async () => (world ??= await makeWorld());

/** One expert with one application, saved as it would be at this status for this many days. */
async function person(status: ApplicationStatus, days: number, options: { name?: string } = {}) {
  const w = await theWorld();
  const { db } = database;
  const expert = await insertAccount(db, 'expert');
  await db
    .update(users)
    .set({ fullName: options.name ?? 'Ada Lovelace' })
    .where(eq(users.id, expert.id));
  const application = await makeApplication(db, expert.id, w.jobId);
  await db
    .update(applications)
    .set({
      status,
      statusChangedAt: daysAgo(days),
      submittedAt: status === 'draft' ? null : daysAgo(days + 1),
      ...(status === 'declined' ? { decidedAt: daysAgo(days) } : {}),
    })
    .where(eq(applications.id, application.id));
  return { expert, application: { ...application, jobId: w.jobId } };
}

async function step(
  application: { id: string; jobId: string },
  jobStepId: string,
  values: Partial<typeof applicationSteps.$inferInsert>,
) {
  const row = await makeApplicationStep(database.db, application, jobStepId);
  await database.db.update(applicationSteps).set(values).where(eq(applicationSteps.id, row.id));
  return row;
}

async function rowOf(applicationId: string): Promise<BoardRow> {
  const board = await readStuckBoard(
    database.db,
    { applicationId },
    { now: NOW, canMoveBack: false },
  );
  const row = board.rows[0];
  if (row === undefined) throw new Error('expected the application to be on the board');
  return row;
}

async function verification(
  expertId: string,
  values: Partial<typeof identityVerifications.$inferInsert>,
) {
  await database.db.insert(identityVerifications).values({
    expertId,
    provider: 'fake',
    providerReference: `ref-${Math.random().toString(36).slice(2)}`,
    ...values,
  });
}

describe('why each application is stuck', () => {
  it('applied: a draft that was never submitted', async () => {
    const p = await person('draft', 4);
    expect(await rowOf(p.application.id)).toMatchObject({
      stage: 'applied',
      reasonCode: 'draft_not_submitted',
      reason: 'Started the application 4 days ago, not submitted',
      daysInStage: 4,
    });
  });

  it('applied: submitted and not reviewed', async () => {
    const p = await person('submitted', 2);
    expect(await rowOf(p.application.id)).toMatchObject({
      stage: 'applied',
      reasonCode: 'submitted_no_review',
      reason: 'Applied 2 days ago, not reviewed yet',
    });
  });

  it('assessment: a test that was never started', async () => {
    const w = await theWorld();
    const p = await person('in_assessment', 6);
    await step(p.application, w.steps.assessment, {
      status: 'available',
      statusChangedAt: daysAgo(6),
    });
    expect(await rowOf(p.application.id)).toMatchObject({
      stage: 'assessment',
      reasonCode: 'assessment_not_started',
      reason: 'Assessment open 6 days ago, not started',
    });
  });

  it('assessment: a quiz started and not submitted', async () => {
    const w = await theWorld();
    const p = await person('in_assessment', 3);
    const row = await step(p.application, w.steps.assessment, {
      status: 'in_progress',
      statusChangedAt: daysAgo(3),
      startedAt: daysAgo(3),
    });
    await database.db.insert(assessmentAttempts).values({
      expertId: p.expert.id,
      assessmentId: w.assessmentId,
      assessmentVersionId: w.assessmentVersionId,
      applicationId: p.application.id,
      applicationStepId: row.id,
      attemptNumber: 1,
      status: 'in_progress',
      startedAt: daysAgo(3),
    });
    expect(await rowOf(p.application.id)).toMatchObject({
      stage: 'assessment',
      reasonCode: 'quiz_not_submitted',
      reason: 'Quiz started 3 days ago, not submitted',
      daysInStage: 3,
    });
  });

  it('assessment: handed in, waiting for ops', async () => {
    const w = await theWorld();
    const p = await person('in_assessment', 2);
    await step(p.application, w.steps.assessment, {
      status: 'in_progress',
      statusChangedAt: daysAgo(2),
      startedAt: daysAgo(3),
      submittedAt: daysAgo(2),
    });
    expect(await rowOf(p.application.id)).toMatchObject({
      reasonCode: 'assessment_review',
      reason: 'Handed in 2 days ago, waiting for ops to review',
    });
  });

  it('assessment: failed, waiting for ops', async () => {
    const w = await theWorld();
    const p = await person('in_assessment', 5);
    await step(p.application, w.steps.assessment, {
      status: 'failed',
      statusChangedAt: daysAgo(5),
    });
    expect(await rowOf(p.application.id)).toMatchObject({
      reasonCode: 'assessment_failed',
      reason: 'Failed the assessment 5 days ago, waiting for ops to decide',
    });
  });

  it('offer: passed and no offer sent', async () => {
    const p = await person('passed', 8);
    const row = await rowOf(p.application.id);
    expect(row).toMatchObject({
      stage: 'offer',
      reasonCode: 'offer_not_sent',
      reason: 'Passed 8 days ago, no offer sent',
    });
    expect(row.actions.map((a) => a.kind)).toEqual(['send_offer', 'open_expert']);
  });

  async function offerFor(
    p: Awaited<ReturnType<typeof person>>,
    values: Partial<typeof offers.$inferInsert>,
  ) {
    const w = await theWorld();
    await database.db.insert(offers).values({
      applicationId: p.application.id,
      projectId: w.projectId,
      rateMinor: 5_000,
      currency: 'GBP',
      createdBy: w.ops.id,
      ...values,
    });
  }

  it('offer: sent and not answered, then expired', async () => {
    const sent = await person('offered', 5);
    await offerFor(sent, { status: 'sent', sentAt: daysAgo(5), expiresAt: daysAgo(-2) });
    expect(await rowOf(sent.application.id)).toMatchObject({
      reasonCode: 'offer_unanswered',
      reason: 'Offer sent 5 days ago, no reply',
    });
    const late = await person('offered', 12);
    await offerFor(late, { status: 'sent', sentAt: daysAgo(12), expiresAt: daysAgo(5) });
    expect(await rowOf(late.application.id)).toMatchObject({
      reasonCode: 'offer_expired',
      reason: 'Offer expired 5 days ago, no reply',
    });
  });

  it('offer: declined', async () => {
    const p = await person('declined', 3);
    await offerFor(p, { status: 'declined', sentAt: daysAgo(6), respondedAt: daysAgo(3) });
    expect(await rowOf(p.application.id)).toMatchObject({
      stage: 'offer',
      reasonCode: 'offer_declined',
      reason: 'Offer declined',
      daysInStage: 3,
    });
  });

  it('a declined application with no declined offer is not on the board', async () => {
    const p = await person('declined', 3);
    const board = await readStuckBoard(
      database.db,
      { applicationId: p.application.id },
      { now: NOW, canMoveBack: false },
    );
    expect(board.rows).toEqual([]);
  });

  it('identity: not started, pending, failed, expired', async () => {
    const none = await person('onboarding', 2);
    expect(await rowOf(none.application.id)).toMatchObject({
      stage: 'identity',
      reasonCode: 'identity_not_started',
      reason: 'Offer accepted 2 days ago, identity check not started',
    });
    const pending = await person('onboarding', 4);
    await verification(pending.expert.id, { status: 'pending', createdAt: daysAgo(4) });
    expect(await rowOf(pending.application.id)).toMatchObject({
      reasonCode: 'identity_pending',
      reason: 'Identity check started 4 days ago, not finished',
    });
    const failed = await person('onboarding', 4);
    await verification(failed.expert.id, {
      status: 'rejected',
      failureReason: 'document_expired',
      completedAt: daysAgo(3),
      createdAt: daysAgo(3),
    });
    expect(await rowOf(failed.application.id)).toMatchObject({
      reasonCode: 'identity_failed',
      reason: 'Identity check failed: document expired',
    });
    const expired = await person('onboarding', 4);
    await verification(expired.expert.id, {
      status: 'approved',
      completedAt: daysAgo(400),
      createdAt: daysAgo(400),
      expiresAt: daysAgo(35),
    });
    expect(await rowOf(expired.application.id)).toMatchObject({
      reasonCode: 'identity_expired',
      reason: 'Identity check expired',
    });
  });

  async function contractFor(
    p: Awaited<ReturnType<typeof person>>,
    values: Partial<typeof contracts.$inferInsert>,
  ) {
    const w = await theWorld();
    await verification(p.expert.id, {
      status: 'approved',
      completedAt: daysAgo(10),
      createdAt: daysAgo(10),
      expiresAt: daysAgo(-300),
    });
    if (values.status === undefined) return;
    await database.db.insert(contracts).values({
      expertId: p.expert.id,
      templateId: w.templateId,
      templateVersionId: w.versionId,
      applicationId: p.application.id,
      ...values,
    });
  }

  it('contract: not sent, sent and unsigned, declined, voided', async () => {
    const none = await person('onboarding', 2);
    await contractFor(none, {});
    expect(await rowOf(none.application.id)).toMatchObject({
      stage: 'contract',
      reasonCode: 'contract_not_started',
      reason: 'Identity done, contract not sent',
    });
    const sent = await person('onboarding', 5);
    await contractFor(sent, { status: 'sent', sentAt: daysAgo(5) });
    const row = await rowOf(sent.application.id);
    expect(row).toMatchObject({
      reasonCode: 'contract_unsigned',
      reason: 'Contract sent 5 days ago, unsigned',
    });
    expect(row.actions[0]).toEqual({ kind: 'nudge', label: 'Resend contract email' });
    const declined = await person('onboarding', 5);
    await contractFor(declined, { status: 'declined' });
    expect(await rowOf(declined.application.id)).toMatchObject({
      reasonCode: 'contract_declined',
      reason: 'Contract declined',
    });
    const voided = await person('onboarding', 5);
    await contractFor(voided, { status: 'voided', voidedAt: daysAgo(1), voidReason: 'test' });
    expect(await rowOf(voided.application.id)).toMatchObject({
      reasonCode: 'contract_voided',
    });
  });

  it('ready and staffed', async () => {
    const ready = await person('ready', 10);
    const row = await rowOf(ready.application.id);
    expect(row).toMatchObject({
      stage: 'ready',
      reasonCode: 'ready_not_staffed',
      reason: 'Ready 10 days, not staffed',
      daysInStage: 10,
    });
    expect(row.actions.map((a) => a.kind)).toEqual(['invite_to_project', 'open_expert']);
    const staffed = await person('staffed', 1);
    expect(await rowOf(staffed.application.id)).toMatchObject({
      stage: 'staffed',
      reasonCode: 'staffed',
      reason: 'Staffed 1 day ago, no change since',
    });
  });
});

describe('days in stage, counts and filters', () => {
  it('counts whole days since the status changed, never negative', () => {
    expect(wholeDays(daysAgo(3.9), NOW)).toBe(3);
    expect(wholeDays(daysAgo(0), NOW)).toBe(0);
    expect(wholeDays(new Date(NOW.getTime() + 1_000), NOW)).toBe(0);
  });

  it('filters by days and stage, longest wait first, and counts per stage', async () => {
    const w = await theWorld();
    const all = await readStuckBoard(database.db, {}, { now: NOW, canMoveBack: false });
    const total = Object.values(all.counts ?? {}).reduce((a, b) => a + b, 0);
    expect(total).toBe(all.rows.length);
    expect(all.countsExact).toBe(true);
    // The SQL stage (filter and counts) agrees with `classify` for every row.
    for (const stage of BOARD_STAGES) {
      const only = await readStuckBoard(database.db, { stage }, { now: NOW, canMoveBack: false });
      expect(only.rows.every((r) => r.stage === stage)).toBe(true);
      expect(only.rows.length).toBe(all.counts?.[stage]);
    }
    // Two at a time: the same rows, in the same order, with no repeats.
    const paged: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await readStuckBoard(
        database.db,
        { limit: 2, cursor },
        { now: NOW, canMoveBack: false },
      );
      expect(page.rows.length).toBeLessThanOrEqual(2);
      paged.push(...page.rows.map((r) => r.applicationId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(paged).toEqual(all.rows.map((r) => r.applicationId));
    const days = all.rows.map((r) => r.daysInStage);
    expect(days).toEqual([...days].sort((a, b) => b - a));

    const old = await readStuckBoard(database.db, { minDays: 7 }, { now: NOW, canMoveBack: false });
    expect(old.rows.length).toBeGreaterThan(0);
    expect(old.rows.every((r) => r.daysInStage >= 7)).toBe(true);

    const ready = await readStuckBoard(
      database.db,
      { stage: 'ready', projectId: w.projectId },
      { now: NOW, canMoveBack: false },
    );
    expect(ready.rows.every((r) => r.stage === 'ready')).toBe(true);
    // The counts ignore the stage filter, so the other stages are still counted.
    expect(ready.counts).toEqual(all.counts);

    const other = await readStuckBoard(
      database.db,
      { projectId: '00000000-0000-4000-8000-000000000000' },
      { now: NOW, canMoveBack: false },
    );
    expect(other.rows).toEqual([]);
  });

  it('shows "move back" only on a local database', () => {
    const local = { NODE_ENV: 'development', DATABASE_URL: 'postgres://u:p@localhost:5433/x' };
    expect(localDatabase(local)).toBe(true);
    expect(localDatabase({ ...local, DATABASE_URL: 'postgres://u:p@db.example.com/x' })).toBe(
      false,
    );
    expect(localDatabase({ ...local, NODE_ENV: 'production' })).toBe(false);
  });

  it('plain words for a vendor reason', () => {
    expect(plainReason('document_expired')).toBe('document expired');
    expect(plainReason(null)).toBe('no reason given');
  });

  it('puts a signed contract and an unsettled assessment on the board with a reason', () => {
    const base = {
      now: NOW,
      statusChangedAt: daysAgo(1),
      daysInStage: 1,
      hasIdentityStep: false,
      assessmentStep: undefined,
      attempt: undefined,
      offer: undefined,
      identity: undefined,
      contract: undefined,
    };
    expect(
      classify({
        ...base,
        status: 'onboarding',
        contract: { status: 'signed', sentAt: null, voidedAt: null, createdAt: daysAgo(2) },
      })?.code,
    ).toBe('contract_signed');
    expect(classify({ ...base, status: 'in_assessment' })?.code).toBe('assessment_waiting_ops');
    // A quiz held for review says so, and where to release it.
    expect(
      classify({
        ...base,
        status: 'in_assessment',
        assessmentStep: {
          status: 'in_progress',
          startedAt: daysAgo(3),
          submittedAt: daysAgo(2),
          statusChangedAt: daysAgo(2),
        },
        attempt: { status: 'submitted', startedAt: daysAgo(3), awaiting: 'ops' },
      }),
    ).toMatchObject({
      code: 'assessment_review',
      reason: 'Awaiting result review: handed in 2 days ago. Release it on Held results',
    });
    expect(classify({ ...base, status: 'withdrawn' })).toBeNull();
  });
});

describe('over HTTP', () => {
  async function browsers() {
    const w = await theWorld();
    const expert = await insertAccount(database.db, 'expert');
    const ops = new TestBrowser(target);
    const exp = new TestBrowser(target);
    expect((await ops.signIn('ops', w.ops.email)).status).toBe(200);
    expect((await exp.signIn('expert', expert.email)).status).toBe(200);
    return { ops, exp, w };
  }

  it('ops can read the board; an expert is refused, and so is nobody signed in', async () => {
    const { ops, exp } = await browsers();
    const read = await ops.query<{ rows: unknown[] }>('ops', 'onboarding.stuckBoard', {});
    expect(read.status).toBe(200);
    expect(read.data?.rows.length).toBeGreaterThan(0);
    const refused = await exp.query('expert', 'onboarding.stuckBoard', {});
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.raw).not.toContain('Ada Lovelace');
    const anonymous = await new TestBrowser(target).query('ops', 'onboarding.stuckBoard', {});
    expect(anonymous.status).toBe(401);
    // An expert cannot send the reminders or move anyone either.
    expect(
      (await exp.mutate('expert', 'onboarding.nudgeExpert', { applicationId: NOW_ID })).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await exp.mutate('expert', 'onboarding.moveBackOneStage', {
          applicationId: NOW_ID,
          confirm: true,
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it('a nudge queues one email, even when sent twice', async () => {
    const { ops } = await browsers();
    const p = await person('onboarding', 6, { name: 'Grace Hopper' });
    await verification(p.expert.id, { status: 'pending', createdAt: daysAgo(6) });
    const [one, two] = await Promise.all([
      ops.mutate<{ status: string }>('ops', 'onboarding.nudgeExpert', {
        applicationId: p.application.id,
      }),
      ops.mutate<{ status: string }>('ops', 'onboarding.nudgeExpert', {
        applicationId: p.application.id,
      }),
    ]);
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    const again = await ops.mutate<{ status: string }>('ops', 'onboarding.nudgeExpert', {
      applicationId: p.application.id,
    });
    expect(again.data?.status).toBe('already_sent');
    const sent = await database.db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientUserId, p.expert.id));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'expert.nudge', channel: 'email' });
  });

  it('moves one application back a stage on a local database, and says what it did', async () => {
    const { ops } = await browsers();
    const p = await person('passed', 3);
    const moved = await ops.mutate<{ lines: string[] }>('ops', 'onboarding.moveBackOneStage', {
      applicationId: p.application.id,
      confirm: true,
    });
    expect(moved.status, moved.raw).toBe(200);
    expect(moved.data?.lines.length).toBeGreaterThan(0);
    const [after] = await database.db
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, p.application.id));
    expect(after?.status).not.toBe('passed');
  });

  it('refuses to nudge when ops has to act, and demands a confirm to move back', async () => {
    const { ops } = await browsers();
    const p = await person('passed', 3);
    const nudge = await ops.mutate('ops', 'onboarding.nudgeExpert', {
      applicationId: p.application.id,
    });
    expect(nudge.status).toBe(409);
    const unconfirmed = await ops.mutate('ops', 'onboarding.moveBackOneStage', {
      applicationId: p.application.id,
    });
    expect(unconfirmed.status).toBe(400);
    const [still] = await database.db
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, p.application.id));
    expect(still?.status).toBe('passed');
  });
});

const NOW_ID = '00000000-0000-4000-8000-000000000001';
