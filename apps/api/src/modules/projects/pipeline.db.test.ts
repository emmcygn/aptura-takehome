import {
  expertContactPreferences,
  newId,
  notifications,
  projects,
  projectCallInvitees,
  projectCalls,
  projectInvitations,
} from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createTestApp, insertAccount, TestBrowser } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { insertProject, signInOps } from '../../testing/jobs.js';
import { readProjectMatches, readProjectPipeline } from './pipeline.js';

const database = useTestDatabase();

async function setup() {
  const ops = await signInOps(database.db);
  const projectId = await insertProject(database.db, ops.ops.id, 'active');
  const expert = await insertAccount(database.db, 'expert');
  const optedOut = await insertAccount(database.db, 'expert');
  const expiresAt = new Date(Date.now() + 7 * 86_400_000);
  await database.db.insert(projectInvitations).values([
    {
      id: newId(),
      projectId,
      expertId: expert.id,
      rateMinor: 9_000,
      currency: 'GBP',
      rateUnit: 'hour',
      expiresAt,
      createdBy: ops.ops.id,
    },
    {
      id: newId(),
      projectId,
      expertId: optedOut.id,
      rateMinor: 9_000,
      currency: 'GBP',
      rateUnit: 'hour',
      expiresAt,
      createdBy: ops.ops.id,
    },
  ]);
  await database.db.insert(expertContactPreferences).values({
    expertId: optedOut.id,
    channels: [],
    frequency: 'any',
    topics: ['reminders'],
  });
  return { ...ops, projectId, expert, optedOut };
}

describe('project pipeline actions', () => {
  it('places all 11 seeded DCF cards and returns at least five unlinked matches', async () => {
    await seed(database.db, {
      password: 'final-demo-pipeline-test-password',
      now: new Date('2026-12-04T12:00:00Z'),
    });
    const [project] = await database.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.name, 'DCF task batch – December'));
    expect(project).toBeDefined();

    const pipeline = await readProjectPipeline(database.db, project!.id);
    expect(pipeline.cards).toHaveLength(11);
    expect(pipeline.counts).toMatchObject({
      invited: 3,
      test: 2,
      identity: 2,
      bank: 1,
      terms: 1,
      ready: 1,
      staffed: 1,
    });
    const app = createTestApp(database.db);
    try {
      expect(
        (await readProjectMatches(app.deps, project!.id, 20)).rows.length,
      ).toBeGreaterThanOrEqual(5);
    } finally {
      await app.app.close();
    }
  });

  it('dedupes a chase for the day and explains an email opt-out', async () => {
    const made = await setup();
    const first = await made.browser.mutate<{
      queued: number;
      alreadySent: number;
      skipped: { expertId: string; reason: string }[];
    }>('ops', 'projects.chase', {
      projectId: made.projectId,
      expertIds: [made.expert.id, made.optedOut.id],
    });
    expect(first.error, first.raw).toBeUndefined();
    expect(first.data).toMatchObject({ queued: 1, alreadySent: 0 });
    expect(first.data?.skipped).toEqual([
      expect.objectContaining({
        expertId: made.optedOut.id,
        reason: expect.stringMatching(/turned off/),
      }),
    ]);

    const second = await made.browser.mutate<{ queued: number; alreadySent: number }>(
      'ops',
      'projects.chase',
      { projectId: made.projectId, expertIds: [made.expert.id] },
    );
    expect(second.data).toMatchObject({ queued: 0, alreadySent: 1 });
    const emails = await database.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.recipientUserId, made.expert.id),
          eq(notifications.type, 'expert.nudge'),
        ),
      );
    expect(emails).toHaveLength(1);
  });

  it('creates a call, its invitee and one email, then serves owned ICS', async () => {
    const made = await setup();
    const startsAt = new Date(Date.now() + 86_400_000).toISOString();
    const scheduled = await made.browser.mutate<{
      callId: string;
      sent: string[];
      skipped: unknown[];
    }>('ops', 'projects.scheduleCall', {
      projectId: made.projectId,
      kind: 'one_to_one',
      title: 'Scoping call',
      startsAt,
      durationMinutes: 30,
      joinUrl: 'https://meet.example.test/scoping',
      expertIds: [made.expert.id],
    });
    expect(scheduled.error, scheduled.raw).toBeUndefined();
    expect(scheduled.data).toMatchObject({ sent: [made.expert.id], skipped: [] });
    expect(
      await database.db
        .select()
        .from(projectCalls)
        .where(eq(projectCalls.id, scheduled.data!.callId)),
    ).toHaveLength(1);
    expect(
      await database.db
        .select()
        .from(projectCallInvitees)
        .where(eq(projectCallInvitees.callId, scheduled.data!.callId)),
    ).toEqual([expect.objectContaining({ expertId: made.expert.id, emailedAt: expect.any(Date) })]);
    expect(
      await database.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.recipientUserId, made.expert.id),
            eq(notifications.type, 'expert.call_invite'),
          ),
        ),
    ).toHaveLength(1);

    const expert = new TestBrowser(made.app);
    expect((await expert.signIn('expert', made.expert.email)).status).toBe(200);
    const mine = await expert.query<{ calls: { id: string }[] }>('expert', 'calls.mine');
    expect(mine.data?.calls.map(({ id }) => id)).toEqual([scheduled.data!.callId]);
    const ics = await expert.query<{ content: string }>('expert', 'calls.ics', {
      callId: scheduled.data!.callId,
    });
    expect(ics.data?.content).toContain('BEGIN:VCALENDAR\r\n');
    expect(ics.data?.content).toContain('DTSTART:');
  });
});
