import { appendFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, inject, it } from 'vitest';
import { assessmentResults } from './assessment-results.js';
import { createDb } from './client.js';
import { newId } from './ids.js';
import { MIGRATIONS_FOLDER, runMigrations } from './migrate.js';
import { makeAssessment, makeUser } from './testing/fixtures.js';
import { createScratchDatabase, migrationsUpTo } from './testing/scratch.js';

it('upgrades real pre-results rows and rolls the entire migration back on failure', async () => {
  const file = readdirSync(MIGRATIONS_FOLDER).find((name) =>
    name.endsWith('_assessment_results.sql'),
  );
  if (file === undefined) throw new Error('Missing assessment results migration');
  const tag = file.slice(0, -4);
  const previous = migrationsUpTo(tag, { inclusive: false });
  const invalid = migrationsUpTo(tag);
  const upgrade = migrationsUpTo(tag);
  const scratch = await createScratchDatabase(inject('databaseUrl'));
  const db = createDb(scratch.url);
  try {
    await runMigrations(db, { migrationsFolder: previous });
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const { assessment, version } = await makeAssessment(db, ops.id);
    const resultId = newId();
    const openId = newId();
    const expiredId = newId();
    const original = '2026-01-01T12:00:00.123456Z';
    await db.execute(sql`
      INSERT INTO public.expert_step_results
        (id, expert_id, assessment_id, kind, status, decided_at, expires_at, created_at, updated_at)
      VALUES (${resultId}, ${expert.id}, ${assessment.id}, 'project_test', 'passed',
              ${original}, '2026-06-01T12:00:00Z', ${original}, ${original})
    `);
    await db.execute(sql`
      INSERT INTO public.assessment_attempts
        (id, expert_id, assessment_id, assessment_version_id, attempt_number, status, started_at, graded_at, passed)
      VALUES (${openId}, ${expert.id}, ${assessment.id}, ${version.id}, 1, 'in_progress', ${original}, NULL, NULL),
             (${expiredId}, ${expert.id}, ${assessment.id}, ${version.id}, 2, 'expired', ${original}, ${original}, true)
    `);
    appendFileSync(join(invalid, `${tag}.sql`), '\n--> statement-breakpoint\nSELECT 1 / 0;\n');
    await expect(runMigrations(db, { migrationsFolder: invalid })).rejects.toThrow();
    const [afterFailure] = await db.execute<{ baseline: string | null; result: boolean }>(sql`
      SELECT to_regclass('public.assessment_result_baselines')::text AS baseline,
        EXISTS (SELECT 1 FROM public.expert_step_results WHERE id = ${resultId}) AS result
    `);
    expect(afterFailure).toEqual({ baseline: null, result: true });

    expect(await runMigrations(db, { migrationsFolder: upgrade })).toHaveLength(1);
    expect(await runMigrations(db, { migrationsFolder: upgrade })).toEqual([]);
    const [origin] = await db.execute(sql`
      SELECT r.source_baseline_id, b.id,
        b.decided_at = r.decided_at AND b.created_at = r.created_at AND b.updated_at = r.updated_at AS same_dates,
        extract(microseconds FROM r.updated_at)::int AS microseconds
      FROM public.expert_step_results r JOIN public.assessment_result_baselines b ON b.id = r.source_baseline_id
      WHERE r.id = ${resultId}
    `);
    expect(origin).toEqual({
      source_baseline_id: resultId,
      id: resultId,
      same_dates: true,
      microseconds: 123456,
    });
    expect(
      await assessmentResults.getCurrent(db, {
        expertIds: [expert.id],
        asOf: new Date('2026-02-01'),
      }),
    ).toMatchObject([{ resultId, source: { kind: 'baseline', id: resultId }, score: null }]);
    const details = await db.execute(sql`
      SELECT id, awaiting, end_reason, ended_at IS NOT NULL AS ended
      FROM public.assessment_attempts ORDER BY attempt_number
    `);
    expect([...details]).toEqual([
      { id: openId, awaiting: 'expert', end_reason: null, ended: false },
      { id: expiredId, awaiting: null, end_reason: 'time_limit', ended: true },
    ]);
  } finally {
    await db.$client.end();
    await scratch.drop();
    for (const folder of [previous, invalid, upgrade])
      rmSync(folder, { recursive: true, force: true });
  }
}, 45_000);
