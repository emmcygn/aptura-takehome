import {
  applications,
  events,
  expertProfiles,
  newId,
  notes,
  projectAssignments,
  projects,
} from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  makeApplication,
  makeJob,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';

const database = useTestDatabase();
let target: TestApp;

beforeAll(() => {
  target = createTestApp(database.db);
});
afterAll(() => target.app.close());

interface Record {
  profile: { id: string; poolStatus: string; skills: string[] };
  applications: { id: string; status: string; history: { type: string }[] }[];
  projects: { id: string; status: string; removalReason: string | null }[];
  notes: { body: string; authorName: string }[];
  poolRemoval: { reason: string; occurredAt: string } | null;
}

/** An ops user signed in, and an expert staffed on one project through one application. */
async function staffedExpert() {
  const { db } = database;
  const ops = await insertAccount(db, 'ops');
  const expert = await insertAccount(db, 'expert');
  await db
    .update(expertProfiles)
    .set({ skills: ['clinical trials'], domains: ['healthcare'] })
    .where(eq(expertProfiles.userId, expert.id));
  const project = await makeProject(db, ops.id);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  const job = await makeJob(db, ops.id, project.id);
  const application = await makeApplication(db, expert.id, job.id);
  await db
    .update(applications)
    .set({ status: 'staffed', submittedAt: new Date() })
    .where(eq(applications.id, application.id));
  // A saved stage change, as the step engine writes it.
  await db.insert(events).values({
    actorUserId: expert.id,
    actorRole: 'expert',
    type: 'application.created',
    subjectType: 'application',
    subjectId: application.id,
    expertId: expert.id,
    payload: { jobId: job.id, carriedSteps: 0 },
  });
  const assignmentId = newId();
  await db.insert(projectAssignments).values({
    id: assignmentId,
    projectId: project.id,
    expertId: expert.id,
    applicationId: application.id,
    assignedBy: ops.id,
  });
  const opsBrowser = new TestBrowser(target);
  expect((await opsBrowser.signIn('ops', ops.email)).status).toBe(200);
  const read = async () => {
    const reply = await opsBrowser.query<Record>('ops', 'experts.record', { expertId: expert.id });
    expect(reply.status).toBe(200);
    if (reply.data === undefined) throw new Error('No record');
    return reply.data;
  };
  return { ops, expert, project, application, assignmentId, opsBrowser, read };
}

describe('the ops expert record', () => {
  it('shows the profile, skills, applications with stage history, projects and notes', async () => {
    const world = await staffedExpert();
    const added = await world.opsBrowser.mutate('ops', 'experts.addNote', {
      expertId: world.expert.id,
      body: '  Strong protocol reviewer.  ',
    });
    expect(added.status).toBe(200);
    const record = await world.read();
    expect(record.profile).toMatchObject({ id: world.expert.id, poolStatus: 'active' });
    expect(record.profile.skills).toEqual(['clinical trials']);
    expect(record.applications).toHaveLength(1);
    expect(record.applications[0]?.history.map(({ type }) => type)).toEqual([
      'application.created',
    ]);
    expect(record.projects).toEqual([
      expect.objectContaining({ id: world.assignmentId, status: 'active', removalReason: null }),
    ]);
    // Saved trimmed, and an event says a note exists without its text.
    expect(record.notes).toEqual([
      expect.objectContaining({ body: 'Strong protocol reviewer.', authorName: 'Test Person' }),
    ]);
    const [created] = await database.db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.expertId, world.expert.id), eq(events.type, 'note.created')));
    expect(created?.payload).toEqual({});
  });

  it('refuses a blank or too long note', async () => {
    const world = await staffedExpert();
    for (const body of ['   ', 'x'.repeat(5_001)]) {
      const reply = await world.opsBrowser.mutate('ops', 'experts.addNote', {
        expertId: world.expert.id,
        body,
      });
      expect(reply.status).toBe(400);
    }
    const saved = await database.db.select().from(notes).where(eq(notes.expertId, world.expert.id));
    expect(saved).toHaveLength(0);
  });

  it('records a project removal with its reason, who and when, and only once', async () => {
    const world = await staffedExpert();
    const input = {
      assignmentId: world.assignmentId,
      reason: 'performance',
      note: 'Missed two deadlines.',
    };
    const first = await world.opsBrowser.mutate('ops', 'staffing.removeAssignment', input);
    expect(first.status).toBe(200);

    const [saved] = await database.db
      .select()
      .from(projectAssignments)
      .where(eq(projectAssignments.id, world.assignmentId));
    expect(saved).toMatchObject({
      status: 'removed',
      removalReason: 'performance',
      removalNote: 'Missed two deadlines.',
      removedBy: world.ops.id,
    });
    expect(saved?.endedAt).toBeInstanceOf(Date);
    const [removed] = await database.db
      .select({ payload: events.payload, occurredAt: events.occurredAt })
      .from(events)
      .where(
        and(
          eq(events.type, 'project_assignment.removed'),
          eq(events.subjectId, world.assignmentId),
        ),
      );
    expect(removed?.payload).toEqual({
      projectId: world.project.id,
      applicationId: world.application.id,
      reason: 'performance',
    });
    // Its last active assignment ended, so the application is ready again.
    const [application] = await database.db
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, world.application.id));
    expect(application?.status).toBe('ready');

    const second = await world.opsBrowser.mutate('ops', 'staffing.removeAssignment', input);
    expect(second.status).toBe(409);
    expect(second.error?.data).toMatchObject({ reason: 'already_removed' });
    const all = await database.db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.type, 'project_assignment.removed'),
          eq(events.subjectId, world.assignmentId),
        ),
      );
    expect(all).toHaveLength(1);
    expect((await world.read()).projects[0]).toMatchObject({
      status: 'removed',
      removalReason: 'performance',
    });
  });

  it('records a pool removal with its reason and time, and only once', async () => {
    const world = await staffedExpert();
    const input = { expertId: world.expert.id, reason: 'integrity', note: 'Shared quiz answers.' };
    const first = await world.opsBrowser.mutate('ops', 'experts.removeFromPool', input);
    expect(first.status).toBe(200);

    const record = await world.read();
    expect(record.profile.poolStatus).toBe('blocked');
    expect(record.poolRemoval).toMatchObject({ reason: 'integrity' });
    expect(Number.isNaN(Date.parse(String(record.poolRemoval?.occurredAt)))).toBe(false);
    // The free text is a private note. The event keeps only fixed values.
    expect(record.notes.map(({ body }) => body)).toEqual(['Shared quiz answers.']);
    const [changed] = await database.db
      .select({ payload: events.payload, actor: events.actorUserId })
      .from(events)
      .where(
        and(eq(events.expertId, world.expert.id), eq(events.type, 'expert.pool_status_changed')),
      );
    expect(changed).toEqual({
      payload: { from: 'active', to: 'blocked', reason: 'integrity' },
      actor: world.ops.id,
    });

    const second = await world.opsBrowser.mutate('ops', 'experts.removeFromPool', input);
    expect(second.status).toBe(409);
    expect(second.error?.data).toMatchObject({ reason: 'already_removed' });
    const all = await database.db
      .select({ id: events.id })
      .from(events)
      .where(
        and(eq(events.expertId, world.expert.id), eq(events.type, 'expert.pool_status_changed')),
      );
    expect(all).toHaveLength(1);
  });

  // Compliance C42: removal is final, so it always says why.
  it('refuses a pool removal without a note of at least 10 characters', async () => {
    const world = await staffedExpert();
    for (const note of [undefined, 'bad'] as const) {
      const reply = await world.opsBrowser.mutate('ops', 'experts.removeFromPool', {
        expertId: world.expert.id,
        reason: 'performance',
        ...(note === undefined ? {} : { note }),
      });
      expect(reply.error?.data).toMatchObject({ reason: 'note_required' });
    }
    expect((await world.read()).profile.poolStatus).not.toBe('blocked');
  });

  it('refuses an unknown expert', async () => {
    const world = await staffedExpert();
    const reply = await world.opsBrowser.query('ops', 'experts.record', { expertId: newId() });
    expect(reply.status).toBe(404);
  });
});
