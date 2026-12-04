import {
  applicationSteps,
  applications,
  assessmentResultBaselines,
  assessmentResults,
  assessments,
  eraseExpertPersonalData,
  events,
  expertProfiles,
  expertStepResults,
  jobs,
  jobSteps,
  newId,
  offers,
  outboxMessages,
  projectAssignments,
  projects,
  users,
} from '@aptura/db';
import { SEED_EMAILS, seed } from '@aptura/db/seed';
import { and, eq, inArray } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { createTestApp } from '../../testing/app.js';
import { assignExpert } from './assignment-action.js';
import { readPreview } from './assignment-reads.js';
import { createStaffingService } from './service.js';

const database = useTestDatabase();
const day = new Date('2025-01-01T00:00:00Z');
const later = new Date('2025-01-02T00:00:00Z');
const expiresAt = new Date('2025-01-03T00:00:00Z');
const ready = { status: 'ready', submittedAt: day } as const;

async function fixture() {
  const db = database.db;
  const staffing = createStaffingService(db);
  const actorId = (await insertUser(db, 'ops')).id;
  const expertId = (await insertUser(db, 'expert')).id;
  const project = async () => {
    const id = newId();
    await db.insert(projects).values({
      id,
      name: 'Test project',
      status: 'active',
      headcountTarget: 1,
      createdBy: actorId,
    });
    return id;
  };
  const projectId = await project();
  const application = async (
    forProject: string | null,
    statusChangedAt = day,
    status: 'ready' | 'staffed' | 'submitted' = 'ready',
  ) => {
    const jobId = newId();
    const id = newId();
    await db.insert(jobs).values({
      id: jobId,
      projectId: forProject,
      title: 'Test listing',
      description: 'Test description',
      createdBy: actorId,
    });
    await db.insert(applications).values({
      ...ready,
      id,
      expertId,
      jobId,
      status,
      statusChangedAt,
    });
    return { id, jobId };
  };
  const scope = { actorId, projectId };
  const check = (expertIds = [expertId], project = projectId) =>
    staffing.check({ ...scope, projectId: project, expertIds });
  const assign = (id: string, applicationId: string | null = null) =>
    db
      .insert(projectAssignments)
      .values({
        id: newId(),
        expertId: id,
        projectId,
        applicationId,
        assignedBy: actorId,
      })
      .returning({ id: projectAssignments.id });
  return { db, staffing, actorId, expertId, projectId, project, application, scope, check, assign };
}

it('returns the first saved blocker in assignment, account, pool, project and application order', async () => {
  const { db, expertId, projectId, check, assign } = await fixture();
  await db.update(projects).set({ status: 'paused' }).where(eq(projects.id, projectId));
  await db
    .update(expertProfiles)
    .set({ poolStatus: 'paused' })
    .where(eq(expertProfiles.userId, expertId));
  await db.update(users).set({ status: 'suspended' }).where(eq(users.id, expertId));
  await expect(check()).resolves.toMatchObject([
    { status: 'not_eligible', reason: 'account_inactive' },
  ]);
  await db.update(users).set({ status: 'active' }).where(eq(users.id, expertId));
  await expect(check()).resolves.toMatchObject([{ status: 'not_eligible', reason: 'pool_paused' }]);
  await db
    .update(expertProfiles)
    .set({ poolStatus: 'blocked' })
    .where(eq(expertProfiles.userId, expertId));
  await expect(check()).resolves.toMatchObject([
    { status: 'not_eligible', reason: 'pool_blocked' },
  ]);
  await db
    .update(expertProfiles)
    .set({ poolStatus: 'active' })
    .where(eq(expertProfiles.userId, expertId));
  await expect(check()).resolves.toMatchObject([
    { status: 'not_eligible', reason: 'project_not_active' },
  ]);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, projectId));
  await expect(check()).resolves.toMatchObject([
    { status: 'not_eligible', reason: 'no_ready_application' },
  ]);
  const [assignment] = await assign(expertId);
  await db.update(users).set({ status: 'suspended' }).where(eq(users.id, expertId));
  await expect(check()).resolves.toMatchObject([
    { status: 'already_assigned', assignmentId: assignment?.id },
  ]);
});

it('selects a project-local ready application first, then falls back by status time and descending ID', async () => {
  const { application, check, project, projectId } = await fixture();
  const secondProject = await project();
  const thirdProject = await project();
  const olderLocal = await application(projectId);
  const local = await application(projectId, later);
  const tiedLocal = await application(projectId, later);
  await application(projectId, expiresAt, 'submitted');
  const other = await application(secondProject, expiresAt);
  const fallback = await application(null, new Date('2025-01-04'));
  const selected = [local.id, tiedLocal.id].sort().at(-1);

  await expect(check()).resolves.toMatchObject([
    {
      status: 'needs_consent',
      applicationId: selected,
      staffingUrl: `/projects/${projectId}/staffing`,
    },
  ]);
  expect(selected).not.toBe(olderLocal.id);
  await expect(check(undefined, secondProject)).resolves.toMatchObject([
    { applicationId: other.id },
  ]);
  await expect(check(undefined, thirdProject)).resolves.toMatchObject([
    { applicationId: fallback.id },
  ]);
});

it('does not reuse a staffed application for another project', async () => {
  const { application, assign, check, expertId, project, projectId } = await fixture();
  const first = await application(projectId, day, 'staffed');
  const [assignment] = await assign(expertId, first.id);
  const secondProject = await project();
  await expect(check(undefined, secondProject)).resolves.toMatchObject([
    { reason: 'no_ready_application' },
  ]);
  const second = await application(secondProject);
  await expect(check(undefined, secondProject)).resolves.toMatchObject([
    { applicationId: second.id, status: 'needs_consent' },
  ]);
  await expect(check()).resolves.toMatchObject([
    { status: 'already_assigned', assignmentId: assignment?.id },
  ]);
});

it('accepts 100 distinct experts, preserves input order and treats erased accounts as inactive', async () => {
  const { db, expertId, check } = await fixture();
  const ids = Array.from({ length: 99 }, newId).reverse();
  await db.insert(users).values(
    ids.map((id) => ({
      id,
      role: 'expert' as const,
      email: `${id}@example.test`,
      passwordHash: 'test',
      fullName: 'Test Person',
    })),
  );
  await db.transaction((tx) => eraseExpertPersonalData(tx, expertId, { actorUserId: null }));
  const requested = [...ids.slice(0, 50), expertId, ...ids.slice(50)];
  const checked = await check(requested);
  expect(checked.map((row) => row.expertId)).toEqual(requested);
  expect(checked[50]).toMatchObject({
    status: 'not_eligible',
    reason: 'account_inactive',
    applicationId: null,
  });
  await expect(check([])).resolves.toEqual([]);
});

it('checks active ops, project existence and expert existence for every method', async () => {
  const { db, staffing, scope, expertId } = await fixture();
  const terms = {
    rateMinor: 10000,
    currency: 'GBP',
    rateUnit: 'hour',
    hoursPerWeek: null,
    startsOn: null,
  } as const;
  const attempt = async (input: typeof scope & { expertId: string }, reason: string) => {
    const { expertId, ...access } = input;
    const expected = { applicationId: newId(), consentId: newId(), terms };
    await expect(staffing.check({ ...access, expertIds: [expertId] })).rejects.toMatchObject({
      reason,
    });
    await expect(staffing.assign({ ...input, expected, override: null })).rejects.toMatchObject({
      reason,
    });
    await expect(
      staffing.invite({
        ...input,
        expectedApplicationId: expected.applicationId,
        terms: { ...terms, message: null, expiresInDays: 7 },
      }),
    ).rejects.toMatchObject({ reason });
  };
  await attempt({ ...scope, expertId, actorId: expertId }, 'wrong_role');
  await attempt({ ...scope, expertId, actorId: newId() }, 'wrong_role');
  await attempt({ ...scope, expertId, projectId: newId() }, 'not_found');
  await attempt({ ...scope, expertId: newId() }, 'not_found');
  await attempt({ ...scope, expertId: scope.actorId }, 'not_found');
  await db.update(users).set({ status: 'deactivated' }).where(eq(users.id, scope.actorId));
  await attempt({ ...scope, expertId }, 'wrong_role');
});

it('stops at missing consent before expired project tests and headcount and leaves saved rows intact', async () => {
  const { db, actorId, expertId, projectId, application, staffing, scope, check, assign } =
    await fixture();
  const { id: applicationId, jobId } = await application(projectId, later);
  const terms = {
    rateMinor: 12345,
    currency: 'EUR',
    rateUnit: 'case',
    hoursPerWeek: null,
    startsOn: null,
  } as const;
  const offerId = newId();
  await db.insert(offers).values({
    ...terms,
    id: offerId,
    applicationId,
    projectId,
    status: 'accepted',
    sentAt: day,
    respondedAt: later,
    createdBy: actorId,
    message: 'Private offer message',
  });
  const assessmentId = newId();
  const jobStepId = newId();
  const baselineId = newId();
  await db
    .insert(assessments)
    .values({ id: assessmentId, title: 'Required test', kind: 'quiz', createdBy: actorId });
  await db
    .insert(jobSteps)
    .values({ id: jobStepId, jobId, kind: 'project_test', assessmentId, position: 1 });
  const result = {
    expertId,
    assessmentId,
    kind: 'project_test',
    status: 'passed',
    decidedAt: day,
    expiresAt,
  } as const;
  await db
    .insert(assessmentResultBaselines)
    .values({ ...result, id: baselineId, sourceApplicationId: applicationId, updatedAt: day });
  await db
    .insert(expertStepResults)
    .values({ ...result, sourceBaselineId: baselineId, sourceApplicationId: applicationId });
  await db.insert(applicationSteps).values({
    jobId,
    jobStepId,
    applicationId,
    status: 'passed',
    completedAt: day,
    resultBaselineId: baselineId,
  });
  await assign((await insertUser(db, 'expert')).id);
  const readPass = (asOf: Date) =>
    assessmentResults.getPassState(db, {
      expertId,
      assessmentId,
      stepKind: 'project_test',
      source: { kind: 'baseline', id: baselineId },
      asOf,
    });
  await expect(readPass(later)).resolves.toMatchObject({ status: 'current' });
  await expect(readPass(expiresAt)).resolves.toMatchObject({ status: 'expired' });
  await expect(
    assessmentResults.getCurrent(db, { expertIds: [expertId], asOf: expiresAt }),
  ).resolves.toEqual([]);

  const snapshot = () =>
    Promise.all([
      db.select().from(users).orderBy(users.id),
      db.select().from(expertProfiles).orderBy(expertProfiles.userId),
      db.select().from(projects).orderBy(projects.id),
      db.select().from(jobs).orderBy(jobs.id),
      db.select().from(applications).orderBy(applications.id),
      db.select().from(projectAssignments).orderBy(projectAssignments.id),
      db.select().from(offers).orderBy(offers.id),
      db.select().from(jobSteps).orderBy(jobSteps.id),
      db.select().from(applicationSteps).orderBy(applicationSteps.id),
      db.select().from(assessmentResultBaselines).orderBy(assessmentResultBaselines.id),
      db.select().from(expertStepResults).orderBy(expertStepResults.id),
      db.select().from(events).orderBy(events.id),
      db.select().from(outboxMessages).orderBy(outboxMessages.id),
    ]);
  const before = await snapshot();
  await expect(check()).resolves.toEqual([
    {
      expertId,
      applicationId,
      staffingUrl: `/projects/${projectId}/staffing`,
      status: 'needs_consent',
    },
  ]);
  expect(await snapshot()).toEqual(before);
  const expected = { applicationId, consentId: offerId, terms };
  const assignInput = {
    ...scope,
    expertId,
    expected,
    override: { seen: { active: 1, target: 1 }, reason: 'Private override reason' },
  };
  for (let retry = 0; retry < 2; retry++) {
    await expect(staffing.assign(assignInput)).resolves.toEqual({
      expertId,
      status: 'not_eligible',
      reason: 'terms_unavailable',
    });
    expect(await snapshot()).toEqual(before);
    await expect(
      staffing.invite({
        ...scope,
        expertId,
        expectedApplicationId: applicationId,
        terms: { ...terms, message: 'Private invitation message', expiresInDays: 7 },
      }),
    ).resolves.toEqual({ expertId, status: 'not_eligible', reason: 'invitations_unavailable' });
    expect(await snapshot()).toEqual(before);
  }
});

it('keeps its first snapshot when another connection commits a change between reads', async () => {
  const { db, expertId, check, projectId, application } = await fixture();
  await application(projectId);
  const transaction = db.transaction.bind(db);
  let committed = false;
  const gate = vi.spyOn(db, 'transaction').mockImplementationOnce((run, config) =>
    transaction(async (tx) => {
      const session = tx._.session;
      const prepare = session.prepareQuery.bind(session);
      const queries = vi.spyOn(session, 'prepareQuery').mockImplementation((...args) => {
        const query = prepare(...args);
        if (/ from "projects" /i.test(query.getQuery().sql)) {
          const execute = query.execute.bind(query);
          vi.spyOn(query, 'execute').mockImplementationOnce(async (...params) => {
            const row = await execute(...params);
            await db
              .update(expertProfiles)
              .set({ poolStatus: 'blocked' })
              .where(eq(expertProfiles.userId, expertId));
            committed = true;
            return row;
          });
        }
        return query;
      });
      try {
        return await run(tx);
      } finally {
        queries.mockRestore();
      }
    }, config),
  );
  try {
    await expect(check()).resolves.toMatchObject([{ status: 'needs_consent' }]);
    expect(committed).toBe(true);
    expect(gate).toHaveBeenCalledTimes(1);
  } finally {
    gate.mockRestore();
  }
  await expect(check()).resolves.toMatchObject([
    { status: 'not_eligible', reason: 'pool_blocked' },
  ]);
});

it('reports ready, staffed and pre-ready demo records without suggesting Invite or Assign', async () => {
  const { db, staffing } = await fixture();
  await seed(db, { password: 'test seed password' });
  const [actor] = await db
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.email, [...SEED_EMAILS.ops]));
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.name, 'Oncology trial protocol review'));
  if (actor === undefined || project === undefined)
    throw new Error('Missing demo staffing records');
  const people = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(
      inArray(users.email, [
        'ines.castillo@example.com',
        'jonas.weber@example.com',
        'elena.petrova@example.com',
      ]),
    );
  const ids = new Map(people.map(({ id, email }) => [email, id]));
  const readyId = ids.get('ines.castillo@example.com');
  const staffedId = ids.get('jonas.weber@example.com');
  const passedId = ids.get('elena.petrova@example.com');
  if (!readyId || !staffedId || !passedId) throw new Error('Missing demo experts');
  const [assignment] = await db
    .select({ id: projectAssignments.id })
    .from(projectAssignments)
    .where(
      and(eq(projectAssignments.expertId, staffedId), eq(projectAssignments.projectId, project.id)),
    );
  const [application] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.expertId, readyId), eq(applications.status, 'ready')));
  expect(assignment).toBeDefined();
  expect(application).toBeUndefined();
  await expect(
    staffing.check({
      actorId: actor.id,
      projectId: project.id,
      expertIds: [readyId, staffedId, passedId],
    }),
  ).resolves.toMatchObject([
    { expertId: readyId, status: 'not_eligible', reason: 'no_ready_application' },
    { expertId: staffedId, status: 'already_assigned', assignmentId: assignment?.id },
    { expertId: passedId, status: 'not_eligible', reason: 'no_ready_application' },
  ]);
});

// Swarm M3: every seeded Ready expert showed "must agree to the project terms first".
it('lets ops assign the seeded Ready experts who accepted an offer for the project', async () => {
  const { db } = await fixture();
  await seed(db, { password: 'test seed password' });
  const [actor] = await db
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.email, [...SEED_EMAILS.ops]));
  if (actor === undefined) throw new Error('Missing demo ops user');
  const preview = async (projectName: string, email: string) => {
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.name, projectName));
    const [person] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (project === undefined || person === undefined) throw new Error('Missing demo records');
    const reply = await readPreview(db, actor.id, { projectId: project.id, expertId: person.id });
    return { projectId: project.id, expertId: person.id, result: reply.result };
  };
  const oncology = 'Oncology trial protocol review';
  const models = 'Financial model evaluation';
  const liora = await preview(oncology, 'liora.venn@example.com');
  expect(liora.result.status).toBe('can_assign');
  expect((await preview(models, 'soren.quill@example.com')).result.status).toBe('can_assign');
  expect((await preview(models, 'priya.noll@example.com')).result).toMatchObject({
    status: 'not_eligible',
    reason: 'hours_unavailable',
  });
  // The seed gives these a real blocker on purpose; the agreement is no longer it.
  expect((await preview(oncology, 'niko.arlen@example.com')).result).toMatchObject({
    status: 'not_eligible',
    reason: 'hours_unavailable',
  });
  expect((await preview(oncology, 'tamsin.vale@example.com')).result.status).toBe('needs_test');

  if (liora.result.status !== 'can_assign') throw new Error('No preview');
  const { applicationLifecycle } = createTestApp(db).deps.seams;
  await expect(
    assignExpert(db, applicationLifecycle, {
      actorId: actor.id,
      projectId: liora.projectId,
      expertId: liora.expertId,
      expected: liora.result.expected,
    }),
  ).resolves.toMatchObject({ status: 'assigned' });
});
