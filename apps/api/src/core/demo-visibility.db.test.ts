import { expertProfiles, jobs, projects } from '@aptura/db';
import { eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { makeJob, makeProject } from '../../../../packages/db/src/testing/fixtures.js';
import { eligibleJobs } from './eligible-jobs.js';
import { listJobs as listExpertJobs } from '../modules/jobs/listings.js';
import { listJobs as listOpsJobs } from '../modules/jobs/service.js';
import { listProjects } from '../modules/projects/service.js';
import { insertAccount } from '../testing/app.js';
import { useTestDatabase } from '../testing/database.js';

const database = useTestDatabase();

describe('default demo list visibility', () => {
  it('hides scale-seed and swarm fixture projects and jobs from expert and ops lists', async () => {
    const ops = await insertAccount(database.db, 'ops');
    const expert = await insertAccount(database.db, 'expert');
    await database.db
      .update(expertProfiles)
      .set({ detailsCompletedAt: new Date(), domains: ['finance'] })
      .where(eq(expertProfiles.userId, expert.id));

    const normalProject = await makeProject(database.db, ops.id);
    await database.db
      .update(projects)
      .set({ name: 'DCF task batch', status: 'active' })
      .where(eq(projects.id, normalProject.id));
    const scaleProject = await makeProject(database.db, ops.id);
    await database.db
      .update(projects)
      .set({ name: 'Scale demo: valuation model review', status: 'active' })
      .where(eq(projects.id, scaleProject.id));
    const swarmProject = await makeProject(database.db, ops.id);
    await database.db
      .update(projects)
      .set({ name: 'Swarm T2 project 123', status: 'active' })
      .where(eq(projects.id, swarmProject.id));

    const normal = await makeJob(database.db, ops.id, normalProject.id);
    const inScaleProject = await makeJob(database.db, ops.id, scaleProject.id);
    const swarm = await makeJob(database.db, ops.id, normalProject.id);
    const scale = await makeJob(database.db, ops.id, normalProject.id);
    await database.db
      .update(jobs)
      .set({ status: 'published', publishedAt: new Date(), domains: ['finance'] })
      .where(inArray(jobs.id, [normal.id, inScaleProject.id, swarm.id, scale.id]));
    await database.db.update(jobs).set({ title: 'Swarm T2 job 123' }).where(eq(jobs.id, swarm.id));
    await database.db
      .update(jobs)
      .set({ title: 'Valuation analyst (scale demo)' })
      .where(eq(jobs.id, scale.id));

    expect((await listProjects(database.db)).projects.map(({ id }) => id)).toEqual([
      normalProject.id,
    ]);
    expect((await listOpsJobs(database.db, { limit: 50 })).items.map(({ id }) => id)).toEqual([
      normal.id,
    ]);
    expect(
      (await listExpertJobs(database.db, expert.id, { limit: 50 })).jobs.map(({ id }) => id),
    ).toEqual([normal.id]);
    expect((await eligibleJobs(database.db, expert.id)).jobs.map(({ id }) => id)).toEqual([
      normal.id,
    ]);
  });
});
