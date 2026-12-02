import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { qualityRubrics, qualityRubricScores, qualityRubricVersions } from './schema/index.js';
import { makeProject, makeUser, rejectionOf, SQLSTATE } from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

let database: TestDatabase;
let db: Db;
let opsId: string;
let projectId: string;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url);
  opsId = (await makeUser(db, 'ops')).id;
  projectId = (await makeProject(db, opsId)).id;
});

afterAll(async () => {
  await db?.$client.end();
  await database?.drop();
});

async function rubricWithVersion(name: string) {
  const [rubric] = await db
    .insert(qualityRubrics)
    .values({ name, taskType: 'protocol_review', createdBy: opsId })
    .returning();
  if (rubric === undefined) throw new Error('no rubric');
  const [version] = await db
    .insert(qualityRubricVersions)
    .values({ rubricId: rubric.id, version: 1, content: { criteria: [] }, updatedBy: opsId })
    .returning();
  if (version === undefined) throw new Error('no version');
  return { rubric, version };
}

const score = (rubricVersionId: string) => ({
  rubricVersionId,
  assessor: 'fake-v1' as const,
  label: 'sample_01',
  levels: { accuracy: 3 },
  overall: 50,
  scoredBy: opsId,
});

describe('quality_rubrics', () => {
  it('belongs to exactly one project or task type, with a unique tidy name', async () => {
    await db.insert(qualityRubrics).values({ name: 'For one project', projectId });
    const both = await rejectionOf(
      db.insert(qualityRubrics).values({ name: 'Both', projectId, taskType: 'x_y' }),
    );
    expect(both.constraint).toBe('quality_rubrics_scope_check');
    const neither = await rejectionOf(db.insert(qualityRubrics).values({ name: 'Neither' }));
    expect(neither.constraint).toBe('quality_rubrics_scope_check');
    const badType = await rejectionOf(
      db.insert(qualityRubrics).values({ name: 'Bad type', taskType: 'Protocol Review' }),
    );
    expect(badType.constraint).toBe('quality_rubrics_task_type_check');
    const duplicate = await rejectionOf(
      db.insert(qualityRubrics).values({ name: 'For one project', taskType: 'other' }),
    );
    expect(duplicate).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'quality_rubrics_name_unique',
    });
    const padded = await rejectionOf(
      db.insert(qualityRubrics).values({ name: ' Padded ', taskType: 'other' }),
    );
    expect(padded.constraint).toBe('quality_rubrics_name_check');
  });
});

describe('quality_rubric_versions', () => {
  it('numbers versions once per rubric', async () => {
    const { rubric } = await rubricWithVersion('Numbered');
    const again = await rejectionOf(
      db.insert(qualityRubricVersions).values({ rubricId: rubric.id, version: 1, content: {} }),
    );
    expect(again.constraint).toBe('quality_rubric_versions_number_unique');
    const array = await rejectionOf(
      db.insert(qualityRubricVersions).values({ rubricId: rubric.id, version: 2, content: [] }),
    );
    expect(array.constraint).toBe('quality_rubric_versions_content_check');
  });

  it('can be edited while it is a draft', async () => {
    const { version } = await rubricWithVersion('Draft');
    const [saved] = await db
      .update(qualityRubricVersions)
      .set({ content: { criteria: ['edited'] } })
      .where(eq(qualityRubricVersions.id, version.id))
      .returning();
    expect(saved?.content).toEqual({ criteria: ['edited'] });
    expect(saved?.updatedAt.getTime()).toBeGreaterThanOrEqual(version.updatedAt.getTime());
  });

  it('locks on its first score, and then refuses content edits and deletes', async () => {
    const { version } = await rubricWithVersion('Scored');
    await db.insert(qualityRubricScores).values(score(version.id));
    const [locked] = await db
      .select()
      .from(qualityRubricVersions)
      .where(eq(qualityRubricVersions.id, version.id));
    expect(locked?.lockedAt).toBeInstanceOf(Date);

    const edit = await rejectionOf(
      db
        .update(qualityRubricVersions)
        .set({ content: { criteria: ['sneaky'] } })
        .where(eq(qualityRubricVersions.id, version.id)),
    );
    expect(edit).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'quality_rubric_versions_locked',
    });
    const unlock = await rejectionOf(
      db
        .update(qualityRubricVersions)
        .set({ lockedAt: null })
        .where(eq(qualityRubricVersions.id, version.id)),
    );
    expect(unlock.constraint).toBe('quality_rubric_versions_locked');
    const remove = await rejectionOf(
      db.delete(qualityRubricVersions).where(eq(qualityRubricVersions.id, version.id)),
    );
    expect(remove.constraint).toBe('quality_rubric_versions_locked');

    // A second score keeps the first lock time.
    await db.insert(qualityRubricScores).values({ ...score(version.id), label: 'sample_02' });
    const [still] = await db
      .select({ lockedAt: qualityRubricVersions.lockedAt })
      .from(qualityRubricVersions)
      .where(eq(qualityRubricVersions.id, version.id));
    expect(still?.lockedAt?.getTime()).toBe(locked?.lockedAt?.getTime());
  });
});

describe('quality_rubric_scores', () => {
  it('keeps scores in range from a known assessor, with a short label', async () => {
    const { version } = await rubricWithVersion('Score checks');
    const high = await rejectionOf(
      db.insert(qualityRubricScores).values({ ...score(version.id), overall: 101 }),
    );
    expect(high.constraint).toBe('quality_rubric_scores_overall_check');
    const who = await rejectionOf(
      db
        .insert(qualityRubricScores)
        .values({ ...score(version.id), assessor: 'gpt' as unknown as 'claude' }),
    );
    expect(who.constraint).toBe('quality_rubric_scores_assessor_check');
    const label = await rejectionOf(
      db.insert(qualityRubricScores).values({ ...score(version.id), label: '' }),
    );
    expect(label.constraint).toBe('quality_rubric_scores_label_check');
    const fallback = await rejectionOf(
      db.insert(qualityRubricScores).values({ ...score(version.id), fallback: 'Timed out!' }),
    );
    expect(fallback.constraint).toBe('quality_rubric_scores_fallback_check');
  });
});
