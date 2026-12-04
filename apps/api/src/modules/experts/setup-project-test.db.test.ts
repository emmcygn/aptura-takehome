import { assessmentAttempts, jobs, projectInvitations, projectTestRequirements } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  makeAssessment,
  makeJob,
  makeProject,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { insertAccount } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { readMySetup } from './setup.js';

const database = useTestDatabase();

describe('accepted invitation setup tests', () => {
  it('shows the project test until a project-level attempt passes', async () => {
    const ops = await insertAccount(database.db, 'ops');
    const expert = await insertAccount(database.db, 'expert');
    const project = await makeProject(database.db, ops.id);
    const job = await makeJob(database.db, ops.id, project.id);
    await database.db
      .update(jobs)
      .set({ status: 'published', publishedAt: new Date() })
      .where(eq(jobs.id, job.id));
    const { assessment, version } = await makeAssessment(database.db, ops.id);
    await database.db.insert(projectTestRequirements).values({
      projectId: project.id,
      assessmentId: assessment.id,
      createdBy: ops.id,
    });
    await database.db.insert(projectInvitations).values({
      projectId: project.id,
      expertId: expert.id,
      status: 'accepted',
      rateMinor: 9_000,
      currency: 'GBP',
      rateUnit: 'hour',
      expiresAt: new Date(Date.now() + 86_400_000),
      respondedAt: new Date(),
      createdBy: ops.id,
    });

    expect((await readMySetup(database.db, expert.id)).projectTests).toEqual([
      expect.objectContaining({
        title: 'SQL quiz',
        jobTitle: 'Data engineer',
        state: 'available',
      }),
    ]);

    const ended = new Date();
    await database.db.insert(assessmentAttempts).values({
      expertId: expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
      projectId: project.id,
      attemptNumber: 1,
      status: 'graded',
      submittedAt: ended,
      gradedAt: ended,
      endedAt: ended,
      endReason: 'handed_in',
      finalScore: 80,
      passed: true,
    });

    expect((await readMySetup(database.db, expert.id)).projectTests).toEqual([]);
  });
});
