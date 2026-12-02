import { applications, expertProfiles, newId, projectAssignments, projects } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  makeApplication,
  makeJob,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';

/*
 * Ops-only data on the expert record: note bodies, removal reasons and removal
 * notes. None of it may reach a route an expert can call.
 */
const database = useTestDatabase();
let target: TestApp;

beforeAll(() => {
  target = createTestApp(database.db);
});
afterAll(() => target.app.close());

const NOTE = 'opsonly-note-7f3a';
const PROJECT_NOTE = 'opsonly-removal-9c1d';
const POOL_NOTE = 'opsonly-pool-2b8e';
// Reasons that appear nowhere else in an expert's data, so a match means a leak.
const PROJECT_REASON = 'performance';
const POOL_REASON = 'expert_request';

/** Every expert read that can return this expert's own data, by route. */
async function expertReads(browser: TestBrowser, applicationId: string) {
  const reads: [string, unknown][] = [
    ['auth.me', undefined],
    ['applications.mine', {}],
    ['applications.get', { applicationId }],
    ['experts.myDetails', undefined],
    ['profiles.getMine', undefined],
    ['profiles.cvReview', undefined],
    ['staffing.myAssignments', {}],
    ['staffing.myConsents', undefined],
    ['onboarding.myOffers', undefined],
    ['assessments.delivery.listMine', {}],
    ['jobs.list', {}],
  ];
  return Promise.all(
    reads.map(async ([path, input]) => ({
      path,
      ...(await browser.query('expert', path, input)),
    })),
  );
}

function expectNoPrivateData(replies: { status: number; raw: string }[]) {
  for (const reply of replies) {
    // A refusal is fine; leaking in the reply body is not.
    for (const secret of [NOTE, PROJECT_NOTE, POOL_NOTE, PROJECT_REASON, POOL_REASON]) {
      expect(reply.raw).not.toContain(secret);
    }
    expect(reply.raw).not.toMatch(/removalReason|removalNote|removal_reason|removal_note/);
  }
}

it('keeps notes and removal reasons off every expert route', async () => {
  const { db } = database;
  const ops = await insertAccount(db, 'ops');
  const expert = await insertAccount(db, 'expert');
  const project = await makeProject(db, ops.id);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  const job = await makeJob(db, ops.id, project.id);
  const application = await makeApplication(db, expert.id, job.id);
  await db
    .update(applications)
    .set({ status: 'staffed', submittedAt: new Date() })
    .where(eq(applications.id, application.id));
  const assignmentId = newId();
  await db.insert(projectAssignments).values({
    id: assignmentId,
    projectId: project.id,
    expertId: expert.id,
    applicationId: application.id,
    assignedBy: ops.id,
  });

  const opsBrowser = new TestBrowser(target);
  const expertBrowser = new TestBrowser(target);
  expect((await opsBrowser.signIn('ops', ops.email)).status).toBe(200);
  expect((await expertBrowser.signIn('expert', expert.email)).status).toBe(200);

  // The expert can't call the ops procedures, or see the record.
  const forbidden = [
    await expertBrowser.query('expert', 'experts.record', { expertId: expert.id }),
    await expertBrowser.mutate('expert', 'experts.addNote', { expertId: expert.id, body: 'x' }),
    await expertBrowser.mutate('expert', 'experts.removeFromPool', {
      expertId: expert.id,
      reason: 'other',
    }),
    await expertBrowser.mutate('expert', 'staffing.removeAssignment', {
      assignmentId,
      reason: 'other',
    }),
  ];
  for (const reply of forbidden) expect(reply.status).toBe(403);

  // Ops writes a note and removes the expert from the project, with a private note.
  expect(
    (await opsBrowser.mutate('ops', 'experts.addNote', { expertId: expert.id, body: NOTE })).status,
  ).toBe(200);
  expect(
    (
      await opsBrowser.mutate('ops', 'staffing.removeAssignment', {
        assignmentId,
        reason: PROJECT_REASON,
        note: PROJECT_NOTE,
      })
    ).status,
  ).toBe(200);

  // The expert is still in the pool, so these reads all work.
  const whileActive = await expertReads(expertBrowser, application.id);
  for (const reply of whileActive)
    expect(`${reply.path} ${reply.status}`).toBe(`${reply.path} 200`);
  expectNoPrivateData(whileActive);

  // Then ops removes the expert from the pool.
  expect(
    (
      await opsBrowser.mutate('ops', 'experts.removeFromPool', {
        expertId: expert.id,
        reason: POOL_REASON,
        note: POOL_NOTE,
      })
    ).status,
  ).toBe(200);
  const [profile] = await db
    .select({ poolStatus: expertProfiles.poolStatus })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expert.id));
  expect(profile?.poolStatus).toBe('blocked');
  expectNoPrivateData(await expertReads(expertBrowser, application.id));

  // Ops still sees all of it on the record.
  const record = await opsBrowser.query('ops', 'experts.record', { expertId: expert.id });
  for (const secret of [NOTE, PROJECT_NOTE, POOL_NOTE, PROJECT_REASON, POOL_REASON]) {
    expect(record.raw).toContain(secret);
  }
});
