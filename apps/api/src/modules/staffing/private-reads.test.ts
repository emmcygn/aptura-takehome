import {
  applications,
  eraseExpertPersonalData,
  expertProfiles,
  projects,
  users,
  type Db,
  type PoolStatus,
  type UserStatus,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  makeApplication,
  makeJob,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { readMyAssignments } from './assignment-reads.js';
import { readMyConsents } from './consent.js';

const database = useTestDatabase();
let target: TestApp;

beforeAll(() => {
  target = createTestApp(database.db);
});
afterAll(() => target.app.close());

const refusal = {
  code: 'FORBIDDEN',
  reason: 'account_blocked',
  message:
    'Your account cannot see this right now. experts@aptura.example is a demo placeholder and is not monitored.',
};

const setPool = (id: string, poolStatus: PoolStatus) =>
  database.db.update(expertProfiles).set({ poolStatus }).where(eq(expertProfiles.userId, id));
const setStatus = (id: string, status: UserStatus) =>
  database.db.update(users).set({ status }).where(eq(users.id, id));

interface ShownOffer {
  id: string;
  agreement: { requirementsRevision: number | null; agreementHash: string } | null;
}

/**
 * An expert who accepted one project offer, with its saved text and consent.
 * The offer is sent and accepted through the onboarding routes.
 */
async function expertWithAgreement() {
  const { db } = database;
  const ops = await insertAccount(db, 'ops');
  const expert = await insertAccount(db, 'expert');
  const project = await makeProject(db, ops.id);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  const job = await makeJob(db, ops.id, project.id);
  const application = await makeApplication(db, expert.id, job.id);
  await db
    .update(applications)
    .set({ status: 'passed', submittedAt: new Date() })
    .where(eq(applications.id, application.id));

  const opsBrowser = new TestBrowser(target);
  const expertBrowser = new TestBrowser(target);
  expect((await opsBrowser.signIn('ops', ops.email)).status).toBe(200);
  expect((await expertBrowser.signIn('expert', expert.email)).status).toBe(200);
  const sent = await opsBrowser.mutate<{ offerId: string }>('ops', 'onboarding.sendOffer', {
    applicationId: application.id,
    terms: {
      rateMinor: 7_654,
      currency: 'GBP',
      rateUnit: 'hour',
      hoursPerWeek: 10,
      startsOn: null,
      message: 'Private message for this expert',
      expiresInDays: 7,
    },
  });
  expect(sent.status).toBe(200);
  const shown = (
    await expertBrowser.query<ShownOffer[]>('expert', 'onboarding.myOffers')
  ).data?.find(({ id }) => id === sent.data?.offerId);
  if (shown?.agreement == null) throw new Error('The open offer has no agreement');
  const accepted = await expertBrowser.mutate('expert', 'onboarding.respondToOffer', {
    offerId: shown.id,
    response: 'accept',
    requirementsRevision: shown.agreement.requirementsRevision,
    agreementHash: shown.agreement.agreementHash,
  });
  expect(accepted.status).toBe(200);
  return { expert };
}

describe('readMyConsents, called directly', () => {
  const read = (db: Db, expertId: string) => readMyConsents(db, expertId);

  it.each(['suspended', 'deactivated'] as const)('refuses a %s expert', async (status) => {
    const { expert } = await expertWithAgreement();
    expect(await read(database.db, expert.id)).toHaveLength(1);
    await setStatus(expert.id, status);
    await expect(read(database.db, expert.id)).rejects.toMatchObject(refusal);
  });

  it('refuses an erased expert, and never returns an empty list', async () => {
    const { expert } = await expertWithAgreement();
    expect(await read(database.db, expert.id)).toHaveLength(1);
    await database.db.transaction(
      (tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }),
      { isolationLevel: 'read committed' },
    );
    await expect(read(database.db, expert.id)).rejects.toMatchObject(refusal);
  });
});

describe('readMyAssignments, called directly', () => {
  it('refuses a blocked expert', async () => {
    const { expert } = await expertWithAgreement();
    await setPool(expert.id, 'blocked');
    await expect(readMyAssignments(database.db, expert.id, {})).rejects.toMatchObject(refusal);
  });
});
