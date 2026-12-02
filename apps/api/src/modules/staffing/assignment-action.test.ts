import {
  applications,
  contracts,
  contractTemplates,
  contractTemplateVersions,
  events,
  expertProfiles,
  files,
  identityVerifications,
  jobs,
  newId,
  offers,
  outboxMessages,
  projectAssignments,
  projectAssignmentTerms,
  projectConsents,
  projects,
  projectStaffingState,
  projectTestRequirements,
  users,
} from '@aptura/db';
import { asc, eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../../core/errors/app-error.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { insertQuiz } from '../../testing/jobs.js';
import { assignReplySchema, previewReplySchema } from './assignment-schemas.js';
import { withdrawConsent } from './consent.js';

/*
 * The real HTTP routes, action and database. The rows before assignment are
 * fixtures, so this doesn't prove the journey that creates them. Requests sent
 * together show a safe result, but not which locks they waited for.
 */

const database = useTestDatabase();
let target: TestApp;
let ops: TestBrowser;
let opsId: string;
let template: { templateId: string; templateVersionId: string };

const past = new Date('2026-01-01T00:00:00Z');
const later = () => new Date(Date.now() + 20 * 86_400_000);
const terms = {
  rateMinor: 12_500,
  currency: 'EUR',
  rateUnit: 'hour',
  hoursPerWeek: 10,
  startsOn: null,
} as const;

beforeAll(async () => {
  const { db } = database;
  target = createTestApp(db);
  const account = await insertAccount(db, 'ops');
  opsId = account.id;
  ops = new TestBrowser(target);
  expect((await ops.signIn('ops', account.email)).status).toBe(200);
  template = { templateId: newId(), templateVersionId: newId() };
  await db
    .insert(contractTemplates)
    .values({ id: template.templateId, key: 'msa', name: 'Test agreement', createdBy: opsId });
  await db.insert(contractTemplateVersions).values({
    id: template.templateVersionId,
    templateId: template.templateId,
    version: 1,
    body: 'Test agreement',
    publishedAt: past,
    createdBy: opsId,
  });
  return () => target.app.close();
});

async function insertProject(headcountTarget: number | null = 2) {
  const id = newId();
  await database.db.insert(projects).values({
    id,
    name: 'Test project',
    status: 'active',
    headcountTarget,
    createdBy: opsId,
  });
  return id;
}

/** One ready application, with its accepted offer and unused consent. */
async function insertReady(expertId: string, projectId: string) {
  const { db } = database;
  const ids = {
    jobId: newId(),
    applicationId: newId(),
    offerId: newId(),
    consentId: newId(),
  };
  await db.insert(jobs).values({
    id: ids.jobId,
    projectId,
    title: 'Test reviewer',
    description: 'Test description',
    createdBy: opsId,
  });
  await db.insert(applications).values({
    id: ids.applicationId,
    jobId: ids.jobId,
    expertId,
    status: 'ready',
    submittedAt: past,
    statusChangedAt: past,
  });
  await db.insert(offers).values({
    ...terms,
    id: ids.offerId,
    applicationId: ids.applicationId,
    projectId,
    status: 'accepted',
    sentAt: past,
    respondedAt: past,
    createdBy: opsId,
  });
  await db.insert(projectConsents).values({
    ...terms,
    id: ids.consentId,
    expertId,
    projectId,
    offerId: ids.offerId,
    consentGeneration: 1,
    requirementsRevision: 1,
    acceptedAt: past,
    expiresAt: later(),
  });
  return ids;
}

/** An expert who can be assigned, with current identity and a signed MSA. */
async function insertCandidate(projectId: string) {
  const { db } = database;
  const account = await insertAccount(db, 'expert');
  const expertId = account.id;
  await db
    .update(expertProfiles)
    .set({ weeklyHoursAvailable: 40 })
    .where(eq(expertProfiles.userId, expertId));
  await db.insert(identityVerifications).values({
    expertId,
    status: 'approved',
    provider: 'fake',
    providerReference: newId(),
    completedAt: past,
    expiresAt: later(),
  });
  const fileId = newId();
  await db.insert(files).values({
    id: fileId,
    ownerUserId: expertId,
    kind: 'contract',
    storageKey: `contracts/${expertId}/${fileId}.pdf`,
    contentType: 'application/pdf',
    sizeBytes: 100,
    uploadedAt: past,
  });
  await db.execute(sql`
    INSERT INTO ${contracts} (
      id, expert_id, template_id, template_version_id, status, sent_at, signed_at,
      signer_name, signed_file_id
    ) VALUES (
      ${newId()}, ${expertId}, ${template.templateId}, ${template.templateVersionId}, 'signed',
      ${past.toISOString()}::timestamptz, ${past.toISOString()}::timestamptz,
      'Test Person', ${fileId}
    )
  `);
  return { expertId, email: account.email, ...(await insertReady(expertId, projectId)) };
}

async function setup(headcountTarget: number | null = 2) {
  const projectId = await insertProject(headcountTarget);
  const person = await insertCandidate(projectId);
  const { applicationId, consentId } = person;
  return {
    projectId,
    ...person,
    input: { projectId, expertId: person.expertId, expected: { applicationId, consentId, terms } },
  };
}

async function assign(input: object) {
  const reply = await ops.mutate('ops', 'staffing.assign', input);
  expect(reply.error).toBeUndefined();
  return assignReplySchema.parse(reply.data);
}

async function preview(projectId: string, expertId: string) {
  const reply = await ops.query('ops', 'staffing.preview', { projectId, expertId });
  expect(reply.error).toBeUndefined();
  return previewReplySchema.parse(reply.data);
}

/** Every row the action can change. */
async function savedRows() {
  const { db } = database;
  return {
    assignments: await db.select().from(projectAssignments).orderBy(asc(projectAssignments.id)),
    terms: await db
      .select()
      .from(projectAssignmentTerms)
      .orderBy(asc(projectAssignmentTerms.assignmentId)),
    consents: await db.select().from(projectConsents).orderBy(asc(projectConsents.id)),
    state: await db
      .select()
      .from(projectStaffingState)
      .orderBy(asc(projectStaffingState.projectId)),
    applications: await db.select().from(applications).orderBy(asc(applications.id)),
    events: await db.select().from(events).orderBy(asc(events.id)),
    jobs: await db.select().from(outboxMessages).orderBy(asc(outboxMessages.id)),
  };
}

async function expectRefused(input: object, refusal: object) {
  const before = await savedRows();
  expect(await assign(input)).toMatchObject(refusal);
  expect(await savedRows()).toEqual(before);
}

describe('assigning one expert', () => {
  it('saves everything once, shows it to both people, and returns it for a repeat', async () => {
    const { db } = database;
    const { projectId, expertId, email, applicationId, offerId, consentId, input } = await setup();
    const list = { projectId };
    expect((await ops.query('ops', 'staffing.readyExperts', list)).data).toEqual({
      project: { id: projectId, name: 'Test project', status: 'active' },
      items: [{ expertId, fullName: 'Test Person', jobTitle: 'Test reviewer' }],
      nextCursor: null,
    });
    const shown = await preview(projectId, expertId);
    expect(shown).toMatchObject({
      person: { id: expertId, fullName: 'Test Person' },
      result: { status: 'can_assign', jobTitle: 'Test reviewer', expected: input.expected },
    });
    if (shown.result.status !== 'can_assign') throw new Error('Expected to be able to assign');

    const before = await savedRows();
    const reply = await assign({ projectId, expertId, expected: shown.result.expected });
    if (reply.status !== 'assigned') throw new Error(`Not assigned: ${reply.status}`);
    const { assignmentId } = reply;

    const [assignment] = await db
      .select()
      .from(projectAssignments)
      .where(eq(projectAssignments.id, assignmentId));
    expect(assignment).toMatchObject({
      projectId,
      expertId,
      applicationId,
      offerId,
      status: 'active',
      roleTitle: null,
      assignedBy: opsId,
      endedAt: null,
    });
    const [savedTerms] = await db
      .select()
      .from(projectAssignmentTerms)
      .where(eq(projectAssignmentTerms.assignmentId, assignmentId));
    expect(savedTerms).toMatchObject({ ...terms, consentId, overTargetReason: null });
    const [times] = await db
      .select({
        status: projectConsents.status,
        same: sql<boolean>`${projectConsents.endedAt} = ${projectAssignments.assignedAt}`,
      })
      .from(projectConsents)
      .innerJoin(projectAssignments, eq(projectAssignments.id, assignmentId))
      .where(eq(projectConsents.id, consentId));
    expect(times).toEqual({ status: 'used', same: true });
    const [state] = await db
      .select()
      .from(projectStaffingState)
      .where(eq(projectStaffingState.projectId, projectId));
    expect(state).toMatchObject({
      consentGeneration: 1,
      requirementsRevision: 1,
      capacityRevision: 2,
    });
    const [application] = await db
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, applicationId));
    expect(application).toEqual({ status: 'staffed' });

    const after = await savedRows();
    const added = after.events.filter(({ id }) => !before.events.some((old) => old.id === id));
    const envelope = { actorUserId: opsId, actorRole: 'ops', expertId };
    expect(added).toMatchObject([
      {
        ...envelope,
        type: 'application.staffed',
        subjectId: applicationId,
        payload: { from: 'ready', to: 'staffed', assignmentId },
      },
      {
        ...envelope,
        type: 'project_consent.used',
        subjectId: consentId,
        payload: { projectId },
      },
      {
        ...envelope,
        type: 'project_assignment.created',
        subjectId: assignmentId,
        payload: { projectId, applicationId, consentId, overTarget: false },
      },
    ]);
    const queued = after.jobs.filter(({ id }) => !before.jobs.some((old) => old.id === id));
    expect(queued.map(({ jobName, payload }) => ({ jobName, payload }))).toEqual(
      added.map(({ id }) => ({ jobName: 'notification.dispatch', payload: { eventId: id } })),
    );

    expect(await assign(input)).toEqual({ expertId, status: 'already_assigned', assignmentId });
    expect(await assign({ ...input, expected: { ...input.expected, consentId: newId() } })).toEqual(
      { expertId, status: 'already_assigned', assignmentId },
    );
    expect(await savedRows()).toEqual(after);

    const saved = {
      assignmentId,
      jobTitle: 'Test reviewer',
      terms,
      assignedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
    };
    expect((await preview(projectId, expertId)).result).toEqual({
      status: 'saved',
      assignment: saved,
    });
    expect((await ops.query('ops', 'staffing.assignments', list)).data).toEqual({
      project: { id: projectId, name: 'Test project' },
      items: [{ ...saved, expertId, fullName: 'Test Person' }],
      nextCursor: null,
    });
    expect((await ops.query('ops', 'staffing.readyExperts', list)).data).toMatchObject({
      items: [],
    });
    const expert = new TestBrowser(target);
    expect((await expert.signIn('expert', email)).status).toBe(200);
    expect((await expert.query('expert', 'staffing.myAssignments', {})).data).toEqual({
      items: [{ ...saved, projectName: 'Test project' }],
      nextCursor: null,
    });
    expect((await expert.mutate('expert', 'staffing.assign', input)).error?.data).toMatchObject({
      httpStatus: 403,
      reason: 'wrong_role',
    });
  });

  it('refuses a full project, then uses the next capacity revision once there is space', async () => {
    const first = await setup(1);
    const second = await insertCandidate(first.projectId);
    const secondInput = {
      projectId: first.projectId,
      expertId: second.expertId,
      expected: { applicationId: second.applicationId, consentId: second.consentId, terms },
    };
    expect(await assign(first.input)).toMatchObject({ status: 'assigned' });
    await expectRefused(secondInput, { status: 'not_eligible', reason: 'project_full' });
    expect((await preview(first.projectId, second.expertId)).result).toEqual({
      status: 'not_eligible',
      reason: 'project_full',
    });

    const { db } = database;
    await db.update(projects).set({ headcountTarget: 2 }).where(eq(projects.id, first.projectId));
    expect(await assign(secondInput)).toMatchObject({ status: 'assigned' });
    const [state] = await db
      .select({ revision: projectStaffingState.capacityRevision })
      .from(projectStaffingState)
      .where(eq(projectStaffingState.projectId, first.projectId));
    expect(state).toEqual({ revision: 3 });
  });

  it('refuses consent withdrawn after the preview, while the application is still ready', async () => {
    const { projectId, expertId, applicationId, consentId, input } = await setup();
    expect((await preview(projectId, expertId)).result.status).toBe('can_assign');
    // The HTTP route is off, so this is the service it would call.
    expect(await withdrawConsent(database.db, { expertId, consentId })).toEqual({
      status: 'withdrawn',
    });
    const [application] = await database.db
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, applicationId));
    expect(application).toEqual({ status: 'ready' });

    await expectRefused(input, { status: 'needs_consent' });
    expect((await preview(projectId, expertId)).result).toEqual({ status: 'needs_consent' });
  });

  it("gives the same refusal for an unknown, wrong-project or other expert's application", async () => {
    const { projectId, expertId, input } = await setup();
    const other = await insertCandidate(projectId);
    const elsewhere = await insertReady(expertId, await insertProject());
    for (const applicationId of [newId(), other.applicationId, elsewhere.applicationId]) {
      await expectRefused(
        { ...input, expected: { ...input.expected, applicationId } },
        { expertId, status: 'not_eligible', reason: 'selection_changed' },
      );
    }
  });

  it('refuses paused and blocked experts, suspended accounts and changed terms', async () => {
    const { db } = database;
    const { expertId, input } = await setup();
    for (const poolStatus of ['paused', 'blocked'] as const) {
      await db
        .update(expertProfiles)
        .set({ poolStatus })
        .where(eq(expertProfiles.userId, expertId));
      await expectRefused(input, { status: 'not_eligible', reason: `pool_${poolStatus}` });
    }
    await db.update(users).set({ status: 'suspended' }).where(eq(users.id, expertId));
    await expectRefused(input, { status: 'not_eligible', reason: 'account_inactive' });
    await db.update(users).set({ status: 'active' }).where(eq(users.id, expertId));
    await db
      .update(expertProfiles)
      .set({ poolStatus: 'active' })
      .where(eq(expertProfiles.userId, expertId));
    await expectRefused(
      { ...input, expected: { ...input.expected, terms: { ...terms, rateMinor: 1 } } },
      { status: 'not_eligible', reason: 'terms_changed' },
    );
  });

  it('refuses without the MSA, over the weekly hours, or with a required project test', async () => {
    const { db } = database;
    const { projectId, expertId, input } = await setup();
    await db
      .update(expertProfiles)
      .set({ weeklyHoursAvailable: 9 })
      .where(eq(expertProfiles.userId, expertId));
    await expectRefused(input, { status: 'not_eligible', reason: 'hours_unavailable' });
    const assessmentId = await insertQuiz(db, opsId);
    await db.insert(projectTestRequirements).values({ projectId, assessmentId, createdBy: opsId });
    await expectRefused(input, { status: 'needs_test', assessmentIds: [assessmentId] });

    const other = await setup();
    await db
      .update(contractTemplates)
      .set({ key: 'other' })
      .where(eq(contractTemplates.id, template.templateId));
    try {
      await expectRefused(other.input, { status: 'needs_renewal', steps: ['contract'] });
    } finally {
      await db
        .update(contractTemplates)
        .set({ key: 'msa' })
        .where(eq(contractTemplates.id, template.templateId));
    }
  });

  it('never reads a BC or infinite identity expiry as current', async () => {
    const { db } = database;
    const { expertId, input } = await setup();
    for (const expiry of ['2999-01-01 00:00:00+00 BC', '-infinity', 'infinity', '10000-01-01']) {
      await db
        .update(identityVerifications)
        .set({ expiresAt: sql`${expiry}::timestamptz` })
        .where(eq(identityVerifications.expertId, expertId));
      await expectRefused(input, { status: 'needs_renewal', steps: ['identity'] });
    }
  });

  it('saves nothing if the last event cannot be saved', async () => {
    const { db } = database;
    const { input } = await setup();
    const before = await savedRows();
    await db.execute(sql`
      CREATE FUNCTION fail_assignment_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced test failure'; END $$
    `);
    await db.execute(sql`
      CREATE TRIGGER fail_assignment_event BEFORE INSERT ON events
      FOR EACH ROW WHEN (NEW.type = 'project_assignment.created')
      EXECUTE FUNCTION fail_assignment_event()
    `);
    try {
      const reply = await ops.mutate('ops', 'staffing.assign', input);
      expect(reply.status).toBe(500);
      expect(reply.raw).not.toContain('forced test failure');
      expect(await savedRows()).toEqual(before);
    } finally {
      await db.execute(sql`DROP TRIGGER fail_assignment_event ON events`);
    }
    expect(await assign(input)).toMatchObject({ status: 'assigned' });
  });

  it('assigns once when two requests arrive together', async () => {
    const { projectId, input } = await setup();
    const replies = await Promise.all([assign(input), assign(input)]);
    expect(replies.map(({ status }) => status).sort()).toEqual(['already_assigned', 'assigned']);
    expect(
      await database.db.$count(projectAssignments, eq(projectAssignments.projectId, projectId)),
    ).toBe(1);
  });

  it('never both assigns an expert and lets them withdraw that consent', async () => {
    const { projectId, expertId, consentId, input } = await setup();
    // The HTTP route is off, so the expert's side is the service it would call,
    // on its own pooled connection, racing the ops assignment route.
    const [reply, withdrawal] = await Promise.all([
      assign(input),
      withdrawConsent(database.db, { expertId, consentId }).then(
        ({ status }) => status,
        (error: unknown) => (error instanceof AppError ? error.reason : error),
      ),
    ]);
    const [consent] = await database.db
      .select({ status: projectConsents.status })
      .from(projectConsents)
      .where(eq(projectConsents.id, consentId));
    const assignments = await database.db.$count(
      projectAssignments,
      eq(projectAssignments.projectId, projectId),
    );
    expect([
      ['assigned', 'stale_state', 'used', 1],
      ['needs_consent', 'withdrawn', 'withdrawn', 0],
    ]).toContainEqual([reply.status, withdrawal, consent?.status, assignments]);
  });

  it('refuses an expert withdrawing consent over HTTP, and changes nothing', async () => {
    const { email, consentId } = await setup();
    const expert = new TestBrowser(target);
    expect((await expert.signIn('expert', email)).status).toBe(200);
    const before = await savedRows();
    expect(await expert.mutate('expert', 'staffing.withdrawConsent', { consentId })).toMatchObject({
      status: 412,
      error: { data: { reason: 'consent_changes_off' } },
    });
    expect(await savedRows()).toEqual(before);
  });
});
