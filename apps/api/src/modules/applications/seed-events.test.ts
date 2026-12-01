import {
  users,
  events,
  applicationSteps,
  assessmentAttempts,
  assessments,
  jobs,
  jobSteps,
} from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { readEvent } from '../../core/events/read-event.js';
import type { EventType } from '../../core/events/record-event.js';
import { eventRegistry } from '../../registry.js';
import { useTestDatabase } from '../../testing/database.js';

const database = useTestDatabase();
const isRegistered = (type: string): type is EventType => eventRegistry.has(type);

it('reads every registered seed event and verifies completed steps against their stored sources', async () => {
  const db = database.db;
  await seed(db, { password: 'seed-test-only' });
  const rows = await db.select({ id: events.id, type: events.type }).from(events);
  const registered = rows.filter(({ type }) => isRegistered(type));
  expect(registered.map(({ type }) => type)).toEqual(
    expect.arrayContaining(['step.completed', 'user.registered']),
  );
  const completions = [];
  for (const { id, type } of registered) {
    if (!isRegistered(type)) throw new Error('Missing registered seed event');
    if (type === 'user.registered') {
      const event = await readEvent(db, id, type);
      const [user] = await db
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, event.subjectId));
      expect(event.payload).toEqual({ role: user?.role });
      continue;
    }
    if (type !== 'step.completed') {
      await readEvent(db, id, type);
      continue;
    }
    const event = await readEvent(db, id, type);
    completions.push(event.payload);
    const [saved] = await db
      .select({
        step: applicationSteps,
        requirement: jobSteps,
        projectId: jobs.projectId,
        assessmentKind: assessments.kind,
        attempt: assessmentAttempts,
      })
      .from(applicationSteps)
      .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
      .innerJoin(jobs, eq(jobs.id, applicationSteps.jobId))
      .leftJoin(assessments, eq(assessments.id, jobSteps.assessmentId))
      .leftJoin(assessmentAttempts, eq(assessmentAttempts.id, applicationSteps.resultAttemptId))
      .where(eq(applicationSteps.id, event.subjectId));
    if (!saved) throw new Error('Missing seeded step');
    expect(event.payload).toEqual({
      applicationId: saved.step.applicationId,
      projectId: saved.requirement.kind === 'project_test' ? saved.projectId : null,
      stepKind: saved.requirement.kind,
      assessmentId: saved.requirement.assessmentId,
      assessmentKind: saved.assessmentKind,
      attemptId: saved.attempt?.id ?? null,
      endReason: saved.attempt?.endReason ?? null,
      passed: saved.step.status === 'passed',
      score: saved.step.score,
      carriedOver: saved.step.carriedOver,
      cause: saved.attempt === null ? 'proof' : 'decision',
    });
  }
  expect(completions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ passed: true, cause: 'decision' }),
      expect.objectContaining({ passed: false, cause: 'decision' }),
      expect.objectContaining({ cause: 'proof' }),
    ]),
  );
});
