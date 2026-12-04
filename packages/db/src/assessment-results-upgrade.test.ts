import { appendFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, inject, it } from 'vitest';
import {
  assessmentAttemptCutoffSql,
  readAssessmentRetryAt,
  readSavedAssessmentAttempts,
  voidAssessmentAttempt,
} from './assessment-attempts.js';
import { assessmentResults, readAssessmentResultCandidate } from './assessment-results.js';
import { createDb } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import { MIGRATIONS_FOLDER, runMigrations } from './migrate.js';
import { assessmentAttempts } from './schema/assessment-attempts.js';
import {
  makeAssessment,
  makeContractTemplate,
  makeJobStep,
  makeUser,
  rejectionOf,
} from './testing/fixtures.js';
import { settledOrBlocked, untilBlocked } from './testing/concurrency.js';
import { createScratchDatabase, migrationsUpTo } from './testing/scratch.js';

const rejectedDates = [
  'infinity',
  '-infinity',
  '0001-12-31 23:59:59+00 BC',
  '10000-01-01 00:00:00+00',
];
const firstDate = '0001-01-01T00:00:00.000000Z';
const lastDate = '9999-12-31T23:59:59.999999Z';

it('upgrades real pre-results rows and rolls the entire migration back on failure', async () => {
  const file = readdirSync(MIGRATIONS_FOLDER).find((name) =>
    name.endsWith('_assessment_results.sql'),
  );
  if (file === undefined) throw new Error('Missing assessment results migration');
  const tag = file.slice(0, -4);
  const previous = migrationsUpTo(tag, { inclusive: false });
  const invalid = migrationsUpTo(tag);
  const upgrade = migrationsUpTo(tag);
  const cvAndFakeOperations = migrationsUpTo('20261201060107_fake_operations');
  const scratch = await createScratchDatabase(inject('databaseUrl'));
  const db = createDb(scratch.url);
  try {
    await runMigrations(db, { migrationsFolder: previous });
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const { assessment, version } = await makeAssessment(db, ops.id, {
      publish: false,
      maxAttempts: null,
    });
    await db.execute(sql`UPDATE public.assessment_versions
      SET retake_cooldown_hours = 24, result_valid_days = 1, published_at = now()
      WHERE id = ${version.id}`);
    // This database intentionally predates fields in today's Drizzle schema.
    const project = { id: newId() };
    const job = { id: newId() };
    await db.execute(sql`INSERT INTO public.projects (id, name, created_by)
      VALUES (${project.id}, 'Atlas', ${ops.id})`);
    await db.execute(sql`INSERT INTO public.jobs (id, project_id, title, description, created_by)
      VALUES (${job.id}, ${project.id}, 'Data engineer', 'Build pipelines.', ${ops.id})`);
    const applicationId = newId();
    await db.execute(sql`INSERT INTO public.applications (id, expert_id, job_id)
      VALUES (${applicationId}, ${expert.id}, ${job.id})`);
    const jobStep = await makeJobStep(db, job.id, 1, 'project_test', assessment.id);
    const failedJobStep = await makeJobStep(db, job.id, 2, 'assessment', assessment.id);
    const stepId = newId();
    const failedStepId = newId();
    const unknownExpert = await makeUser(db, 'expert');
    const resultId = newId();
    const openId = newId();
    const expiredId = newId();
    const datedExpiryId = newId();
    const submittedId = newId();
    const gradedId = newId();
    const voidedId = newId();
    const undatedVoidId = newId();
    const unknownId = newId();
    const timedUnknownId = newId();
    const original = '2026-01-01T12:00:00.123456Z';
    const expiry = '2026-06-01T12:00:00.123456Z';
    const later = '2026-01-02T11:00:00.123456Z';
    await db.execute(sql`
      INSERT INTO public.application_steps
        (id, application_id, job_id, job_step_id, status, score, carried_over, status_changed_at, updated_at)
      VALUES
        (${stepId}, ${applicationId}, ${job.id}, ${jobStep.id}, 'passed', NULL, true, ${original}, ${original}),
        (${failedStepId}, ${applicationId}, ${job.id}, ${failedJobStep.id}, 'failed', 25, false, ${original}, ${original})
    `);
    await db.execute(sql`
      INSERT INTO public.expert_step_results
        (id, expert_id, assessment_id, kind, status, decided_at, expires_at, created_at, updated_at)
      VALUES (${resultId}, ${expert.id}, ${assessment.id}, 'project_test', 'passed',
              ${original}, ${expiry}, ${original}, ${original})
    `);
    await db.execute(sql`
      INSERT INTO public.assessment_attempts
        (id, expert_id, assessment_id, assessment_version_id, project_id, attempt_number, status,
         started_at, due_at, submitted_at, graded_at, final_score, passed, updated_at)
      VALUES
        (${openId}, ${expert.id}, ${assessment.id}, ${version.id}, ${project.id}, 1,
          'in_progress', ${original}, ${original}, NULL, NULL, NULL, NULL, ${original}),
        (${expiredId}, ${expert.id}, ${assessment.id}, ${version.id}, ${project.id}, 2,
          'expired', ${original}, NULL, NULL, ${original}, NULL, true, ${original}),
        (${submittedId}, ${expert.id}, ${assessment.id}, ${version.id}, ${project.id}, 3,
          'submitted', ${original}, NULL, ${original}, NULL, NULL, NULL, ${original}),
        (${gradedId}, ${expert.id}, ${assessment.id}, ${version.id}, ${project.id}, 4,
          'graded', ${original}, NULL, ${original}, ${later}, 95, true, ${original}),
        (${voidedId}, ${expert.id}, ${assessment.id}, ${version.id}, ${project.id}, 5,
          'voided', ${original}, NULL, ${original}, ${later}, 95, true, ${original}),
        (${datedExpiryId}, ${expert.id}, ${assessment.id}, ${version.id}, ${project.id}, 6,
          'expired', ${original}, NULL, ${original}, NULL, NULL, NULL, ${original}),
        (${unknownId}, ${unknownExpert.id}, ${assessment.id}, ${version.id}, NULL, 1,
          'expired', ${original}, NULL, NULL, NULL, NULL, NULL, ${original}),
        (${timedUnknownId}, ${unknownExpert.id}, ${assessment.id}, ${version.id}, NULL, 2,
          'expired', ${original}, ${original}, NULL, NULL, NULL, NULL, ${original}),
        (${undatedVoidId}, ${unknownExpert.id}, ${assessment.id}, ${version.id}, NULL, 3,
          'voided', ${original}, NULL, NULL, NULL, NULL, NULL, ${original})
    `);

    const [journalBefore] = await db.execute(
      sql`SELECT count(*) FROM drizzle.__drizzle_migrations`,
    );
    for (const [table, column, id] of [
      ['expert_step_results', 'decided_at', resultId],
      ['expert_step_results', 'expires_at', resultId],
      ['assessment_attempts', 'due_at', openId],
    ] as const) {
      const row = sql`public.${sql.identifier(table)}`;
      const timestamp = sql.identifier(column);
      const touch = sql.identifier(`${table}_set_updated_at`);
      await db.execute(sql`ALTER TABLE ${row} DISABLE TRIGGER ${touch}`);
      if (column === 'decided_at') {
        await db.execute(sql`UPDATE ${row} SET expires_at = NULL WHERE id = ${id}`);
      }
      // Keep the legacy expiry-after-decision check satisfied while testing the upgrade.
      const dates = column === 'expires_at' ? [rejectedDates[0], rejectedDates[3]] : rejectedDates;
      for (const date of dates) {
        await db.execute(
          sql`UPDATE ${row} SET ${timestamp} = ${date}::timestamptz WHERE id = ${id}`,
        );
        await expect(runMigrations(db, { migrationsFolder: upgrade })).rejects.toThrow(
          `${table} row ${id}: ${column}`,
        );
        const [unchanged] = await db.execute(sql`
          SELECT ${timestamp} = ${date}::timestamptz AS same_value,
                 to_regclass('public.assessment_result_baselines') IS NULL AS no_baselines,
                 NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.assessment_attempts'::regclass
                             AND attname = 'ended_at' AND NOT attisdropped) AS no_progress_columns
          FROM ${row} WHERE id = ${id}
        `);
        expect(unchanged).toEqual({
          same_value: true,
          no_baselines: true,
          no_progress_columns: true,
        });
        const [journalAfter] = await db.execute(
          sql`SELECT count(*) FROM drizzle.__drizzle_migrations`,
        );
        expect(journalAfter).toEqual(journalBefore);
      }
      await db.execute(
        sql`UPDATE ${row} SET ${timestamp} = ${column === 'expires_at' ? expiry : original}::timestamptz WHERE id = ${id}`,
      );
      await db.execute(sql`ALTER TABLE ${row} ENABLE TRIGGER ${touch}`);
    }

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
      SELECT id, status, awaiting, end_reason, extract(microseconds FROM ended_at)::int AS end_us,
        extract(microseconds FROM updated_at)::int AS updated_us
      FROM public.assessment_attempts WHERE expert_id = ${expert.id} ORDER BY attempt_number
    `);
    expect([...details]).toEqual([
      {
        id: openId,
        status: 'in_progress',
        awaiting: 'expert',
        end_reason: null,
        end_us: null,
        updated_us: 123456,
      },
      {
        id: expiredId,
        status: 'expired',
        awaiting: null,
        end_reason: 'time_limit',
        end_us: null,
        updated_us: 123456,
      },
      {
        id: submittedId,
        status: 'submitted',
        awaiting: 'system',
        end_reason: 'handed_in',
        end_us: 123456,
        updated_us: 123456,
      },
      {
        id: gradedId,
        status: 'graded',
        awaiting: null,
        end_reason: 'handed_in',
        end_us: 123456,
        updated_us: 123456,
      },
      {
        id: voidedId,
        status: 'voided',
        awaiting: null,
        end_reason: null,
        end_us: 123456,
        updated_us: 123456,
      },
      {
        id: datedExpiryId,
        status: 'expired',
        awaiting: null,
        end_reason: 'time_limit',
        end_us: 123456,
        updated_us: 123456,
      },
    ]);
    const steps = await db.execute(sql`SELECT status, score::int, carried_over,
      status_changed_at = ${original}::timestamptz AND updated_at = ${original}::timestamptz AS same_dates,
      result_attempt_id, result_baseline_id FROM public.application_steps
      WHERE id IN (${stepId}, ${failedStepId}) ORDER BY status DESC`);
    const preserved = { same_dates: true, result_attempt_id: null, result_baseline_id: null };
    expect([...steps]).toEqual([
      { ...preserved, status: 'passed', score: null, carried_over: true },
      { ...preserved, status: 'failed', score: 25, carried_over: false },
    ]);

    const key = { expertId: expert.id, assessmentId: assessment.id, kind: 'project_test' as const };
    const asOf = new Date('2026-01-02T12:00:00.123Z');
    async function projectCandidate(expected: { kind: 'attempt' | 'baseline'; id: string }) {
      const candidate = await readAssessmentResultCandidate(db, key);
      expect(candidate?.source).toEqual(expected);
      if (candidate === null) throw new Error('No projection candidate');
      await db.execute(sql`UPDATE public.expert_step_results
        SET source_attempt_id = ${expected.kind === 'attempt' ? expected.id : null},
            source_baseline_id = ${expected.kind === 'baseline' ? expected.id : null},
            status = ${candidate.status}, score = ${candidate.score},
            decided_at = ${candidate.decidedAt}::timestamptz,
            expires_at = ${candidate.expiresAt}::timestamptz
        WHERE id = ${resultId}`);
      expect(
        await assessmentResults.getCurrent(db, { expertIds: [expert.id], asOf }),
      ).toMatchObject([{ resultId, source: expected }]);
      const [precision] =
        await db.execute(sql`SELECT extract(microseconds FROM decided_at)::int AS decided,
        extract(microseconds FROM expires_at)::int AS expires FROM public.expert_step_results WHERE id = ${resultId}`);
      expect(precision).toEqual({ decided: 123456, expires: 123456 });
    }
    await projectCandidate({ kind: 'attempt', id: gradedId });
    async function voidAttempt(id: string) {
      expect(await db.transaction((tx) => voidAssessmentAttempt(tx, id))).toBe('voided');
    }
    await voidAttempt(gradedId);
    await projectCandidate({ kind: 'attempt', id: expiredId });
    await voidAttempt(expiredId);
    await projectCandidate({ kind: 'baseline', id: resultId });

    const savedOpen = await readSavedAssessmentAttempts(db, expert.id, [openId]);
    expect(savedOpen).toMatchObject([
      { status: 'in_progress', startedAt: original, dueAt: original },
    ]);
    const predicates = await db.execute(sql`
      SELECT a.status = 'in_progress' AND clock.as_of >= ${assessmentAttemptCutoffSql(sql`a.due_at`)} AS reached
      FROM public.assessment_attempts a
      CROSS JOIN (VALUES
        ('2026-01-01T12:00:05.123455Z'::timestamptz),
        ('2026-01-01T12:00:05.123456Z'::timestamptz),
        ('2026-01-01T12:00:05.123457Z'::timestamptz)
      ) clock(as_of)
      WHERE a.id IN (${openId}, ${timedUnknownId})
      ORDER BY a.status DESC, clock.as_of
    `);
    expect([...predicates]).toEqual(
      [false, true, true, false, false, false].map((reached) => ({ reached })),
    );
    const dueDate = new Date('2026-01-01T12:00:00.123Z');
    expect([
      ...(await db.execute(sql`
        SELECT ${assessmentAttemptCutoffSql(sql`${original}`)} = '2026-01-01T12:00:05.123456Z'::timestamptz AS text_ok,
               ${assessmentAttemptCutoffSql(sql.param(dueDate, assessmentAttempts.dueAt))} = '2026-01-01T12:00:05.123Z'::timestamptz AS date_ok
      `)),
    ]).toEqual([{ text_ok: true, date_ok: true }]);

    const retry = () =>
      db.transaction((tx) => readAssessmentRetryAt(tx, unknownExpert.id, assessment.id));
    const unknownProgress = () =>
      readSavedAssessmentAttempts(db, unknownExpert.id, [unknownId, timedUnknownId, undatedVoidId]);
    expect(await retry()).toBeNull();
    expect(await unknownProgress()).toMatchObject([
      { status: 'expired', endedAt: null, dueAt: null },
      { status: 'expired', endedAt: null, dueAt: original },
      { status: 'voided', endedAt: null },
    ]);
    await db.execute(
      sql`UPDATE public.assessment_attempts SET responses = '{}' WHERE id = ${unknownId}`,
    );
    expect((await unknownProgress())[0]?.endedAt).toBeNull();
    expect(
      await rejectionOf(
        db.execute(sql`UPDATE public.assessment_attempts
      SET ended_at = now() WHERE id = ${unknownId}`),
      ),
    ).toMatchObject({ constraint: 'assessment_attempts_end_time' });

    expect(
      await rejectionOf(
        db.execute(sql`UPDATE public.assessment_attempts
      SET status = 'in_progress', end_reason = NULL WHERE id = ${unknownId}`),
      ),
    ).toMatchObject({ constraint: 'assessment_attempts_end_time' });
    expect(await db.transaction((tx) => voidAssessmentAttempt(tx, timedUnknownId))).toBe('voided');
    expect((await unknownProgress())[1]).toMatchObject({ status: 'voided', endedAt: null });
    expect(await retry()).toBeNull();
    const newIdAfterUpgrade = newId();
    await db.execute(sql`INSERT INTO public.assessment_attempts
      (id, expert_id, assessment_id, assessment_version_id, attempt_number, status, ended_at)
      VALUES (${newIdAfterUpgrade}, ${unknownExpert.id}, ${assessment.id}, ${version.id}, 4, 'expired', ${later})`);
    expect(await retry()).toBe('2026-01-03T11:00:00.123456Z');
    expect(
      await rejectionOf(
        db.execute(sql`UPDATE public.assessment_attempts
      SET ended_at = NULL WHERE id = ${newIdAfterUpgrade}`),
      ),
    ).toMatchObject({ constraint: 'assessment_attempts_end_time' });
    const insertAttempt = (date: string) =>
      db.execute<{ id: string }>(sql`
      INSERT INTO public.assessment_attempts
        (id, expert_id, assessment_id, assessment_version_id, attempt_number, status, started_at, due_at)
      VALUES (${newId()}, ${unknownExpert.id}, ${assessment.id}, ${version.id}, 5, 'in_progress',
              ${firstDate}::timestamptz, ${date}::timestamptz)
      RETURNING id
    `);
    const insertResult = (date: string) =>
      db.execute(sql`
      INSERT INTO public.expert_step_results (id, expert_id, kind, status, decided_at)
      VALUES (${newId()}, ${unknownExpert.id}, 'identity', 'passed', ${date}::timestamptz)
    `);
    const insertBaseline = (decided: string, expires: string | null) =>
      db.execute<{ id: string }>(sql`
      INSERT INTO public.assessment_result_baselines
        (id, expert_id, assessment_id, kind, status, decided_at, expires_at, updated_at)
      VALUES (${newId()}, ${unknownExpert.id}, ${assessment.id}, 'assessment', 'passed',
              ${decided}::timestamptz, ${expires}::timestamptz, now())
      RETURNING id
    `);
    for (const date of rejectedDates) {
      const checked = (constraint: string) => ({ code: '23514', constraint });
      expect(await rejectionOf(insertAttempt(date))).toEqual(
        checked('assessment_attempts_due_at_range'),
      );
      expect(
        await rejectionOf(
          db.execute(sql`UPDATE public.assessment_attempts
        SET due_at = ${date}::timestamptz WHERE id = ${openId}`),
        ),
      ).toEqual(checked('assessment_attempts_due_at_range'));
      expect(await rejectionOf(insertResult(date))).toEqual(
        checked('expert_step_results_decided_at_range'),
      );
      expect(await rejectionOf(insertBaseline(date, null))).toEqual(
        checked('assessment_result_baselines_decided_at_range'),
      );
      expect(
        await rejectionOf(
          db.execute(sql`UPDATE public.expert_step_results
        SET decided_at = ${date}::timestamptz, expires_at = NULL WHERE id = ${resultId}`),
        ),
      ).toEqual(checked('expert_step_results_decided_at_range'));
    }
    const [edgeAttempt] = await insertAttempt(lastDate);
    if (edgeAttempt === undefined) throw new Error('Missing boundary attempt');

    expect(await readSavedAssessmentAttempts(db, unknownExpert.id, [edgeAttempt.id])).toMatchObject(
      [{ startedAt: firstDate, dueAt: lastDate }],
    );
    await insertResult(firstDate);
    expect(await rejectionOf(insertBaseline(firstDate, 'infinity'))).toMatchObject({
      constraint: 'assessment_result_baselines_expires_at_range',
    });
    const [edgeBaseline] = await insertBaseline(firstDate, lastDate);
    if (edgeBaseline === undefined) throw new Error('Missing boundary baseline');
    await db.execute(sql`INSERT INTO public.expert_step_results
      (id, expert_id, assessment_id, kind, status, decided_at, expires_at, source_baseline_id)
      VALUES (${newId()}, ${unknownExpert.id}, ${assessment.id}, 'assessment', 'passed',
              ${firstDate}::timestamptz, ${lastDate}::timestamptz, ${edgeBaseline.id})`);
    const edgeDates = { decidedAt: new Date(firstDate), expiresAt: new Date(lastDate) };
    expect(
      await assessmentResults.getCurrent(db, {
        expertIds: [unknownExpert.id],
        asOf: new Date(firstDate),
      }),
    ).toMatchObject([edgeDates]);
    expect(
      await assessmentResults.getPassState(db, {
        expertId: unknownExpert.id,
        assessmentId: assessment.id,
        stepKind: 'assessment',
        source: { kind: 'baseline', id: edgeBaseline.id },
        asOf: new Date(firstDate),
      }),
    ).toEqual({ status: 'current', ...edgeDates });
    await db.execute(sql`UPDATE public.expert_step_results
      SET expires_at = ${lastDate}::timestamptz WHERE expert_id = ${unknownExpert.id} AND kind = 'identity'`);
    const legacyFileId = newId();
    const legacyFileKey = `cv/${unknownExpert.id}/${legacyFileId}`;
    const legacyRef = `fake-idv-${newId()}`;
    await db.execute(sql`INSERT INTO public.files
      (id, owner_user_id, kind, storage_key, content_type, size_bytes)
      VALUES (${legacyFileId}, ${unknownExpert.id}, 'cv', ${legacyFileKey}, 'text/plain', 4)`);
    const confirmed = newId();
    const retired = newId();
    const purged = newId();
    const held = newId();
    const fileKey = (kind: string, id: string) => `${kind}/${unknownExpert.id}/${id}`;
    const hash = 'a'.repeat(64);
    await db.execute(sql`INSERT INTO public.files
      (id, owner_user_id, kind, storage_key, content_type, size_bytes, sha256,
       uploaded_at)
      VALUES
        (${confirmed}, ${unknownExpert.id}, 'cv', ${fileKey('cv', confirmed)}, 'text/plain', 4, ${hash},
         ${original}::timestamptz),
        (${retired}, ${unknownExpert.id}, 'cv', ${fileKey('cv', retired)}, 'text/plain', 4, ${hash},
         ${original}::timestamptz),
        (${purged}, ${unknownExpert.id}, 'cv', ${fileKey('cv', purged)}, 'text/plain', 4, ${hash},
         ${original}::timestamptz),
        (${held}, ${unknownExpert.id}, 'contract', ${fileKey('contract', held)}, 'application/pdf', 4, ${hash},
         ${original}::timestamptz)`);
    await db.execute(sql`UPDATE public.files SET deleted_at = ${later}::timestamptz
      WHERE id IN (${retired}, ${purged})`);
    await db.execute(
      sql`UPDATE public.files SET purged_at = ${later}::timestamptz WHERE id = ${purged}`,
    );
    const { template, version: contractVersion } = await makeContractTemplate(db, ops.id);
    const contractId = newId();
    await db.execute(sql`INSERT INTO public.contracts
      (id, expert_id, template_id, template_version_id, status, signed_at, signed_file_id, signed_sha256)
      VALUES (${contractId}, ${unknownExpert.id}, ${template.id}, ${contractVersion.id}, 'signed',
              ${later}::timestamptz, ${held}, ${hash})`);
    await db.execute(sql`UPDATE public.expert_profiles SET cv_file_id = ${confirmed}
      WHERE user_id = ${unknownExpert.id}`);
    const submittedApplication = newId();
    await db.execute(sql`INSERT INTO public.applications (id, expert_id, job_id, status, submitted_at)
      VALUES (${submittedApplication}, ${unknownExpert.id}, ${job.id}, 'submitted', ${later}::timestamptz)`);
    await db.execute(sql`INSERT INTO public.fake_provider_states (ref, expert_id, value)
      VALUES (${legacyRef}, ${unknownExpert.id}, '{"status":"pending"}')`);

    expect(await runMigrations(db, { migrationsFolder: cvAndFakeOperations })).toHaveLength(2);
    expect(
      await db.execute(sql`SELECT f.checked_at, o.kind, o.next_cleanup_at IS NOT NULL AS scheduled
      FROM public.files f JOIN public.upload_objects o ON o.file_id = f.id
      WHERE f.id = ${legacyFileId} AND o.storage_key = ${legacyFileKey}`),
    ).toEqual([{ checked_at: null, kind: 'legacy_staging', scheduled: true }]);
    expect(
      await db.execute(sql`SELECT f.id, f.checked_at, f.sha256, o.kind,
        f.uploaded_at IS NOT NULL AS uploaded, f.deleted_at IS NOT NULL AS deleted,
        f.purged_at IS NOT NULL AS purged, o.next_cleanup_at IS NOT NULL AS scheduled
        FROM public.files f LEFT JOIN public.upload_objects o
          ON o.file_id = f.id AND o.storage_key = f.storage_key
        WHERE f.id IN (${confirmed}, ${retired}, ${purged}, ${held})
        ORDER BY CASE f.id WHEN ${confirmed} THEN 1 WHEN ${retired} THEN 2 WHEN ${purged} THEN 3 ELSE 4 END`),
    ).toEqual([
      {
        id: confirmed,
        checked_at: null,
        sha256: hash,
        kind: 'legacy_staging',
        uploaded: true,
        deleted: false,
        purged: false,
        scheduled: false,
      },
      {
        id: retired,
        checked_at: null,
        sha256: null,
        kind: 'legacy_staging',
        uploaded: true,
        deleted: true,
        purged: false,
        scheduled: true,
      },
      {
        id: purged,
        checked_at: null,
        sha256: null,
        kind: 'legacy_staging',
        uploaded: true,
        deleted: true,
        purged: true,
        scheduled: true,
      },
      {
        id: held,
        checked_at: null,
        sha256: hash,
        kind: null,
        uploaded: true,
        deleted: false,
        purged: false,
        scheduled: false,
      },
    ]);
    expect(
      await db.execute(
        sql`SELECT cv_file_id FROM public.expert_profiles WHERE user_id = ${unknownExpert.id}`,
      ),
    ).toEqual([{ cv_file_id: confirmed }]);
    expect(
      await db.execute(sql`SELECT signed_file_id, signed_sha256, hold_released_at
        FROM public.contracts WHERE id = ${contractId}`),
    ).toEqual([{ signed_file_id: held, signed_sha256: hash, hold_released_at: null }]);
    expect(
      await db.execute(sql`SELECT status, cv_file_id FROM public.applications
        WHERE id = ${submittedApplication}`),
    ).toEqual([{ status: 'submitted', cv_file_id: null }]);
    expect(
      await db.execute(sql`SELECT ref FROM public.fake_operations WHERE ref = ${legacyRef}`),
    ).toEqual([{ ref: legacyRef }]);
    expect(
      await db.execute(sql`SELECT cv_file_id FROM public.applications WHERE id = ${applicationId}`),
    ).toEqual([{ cv_file_id: null }]);
    await db.transaction((tx) =>
      eraseExpertPersonalData(tx, unknownExpert.id, { actorUserId: null }),
    );
    expect(await readSavedAssessmentAttempts(db, unknownExpert.id, [edgeAttempt.id])).toEqual([]);
  } finally {
    await db.$client.end();
    await scratch.drop();
    for (const folder of [previous, invalid, upgrade, cvAndFakeOperations])
      rmSync(folder, { recursive: true, force: true });
  }
}, 45_000);

it('locks tables in the same order as the rest of the upgrade, so it cannot deadlock a reader', async () => {
  const file = readdirSync(MIGRATIONS_FOLDER).find((name) =>
    name.endsWith('_assessment_results.sql'),
  );
  if (file === undefined) throw new Error('Missing assessment results migration');
  const lock = /^LOCK TABLE [^;]+;/m.exec(readFileSync(join(MIGRATIONS_FOLDER, file), 'utf8'))?.[0];
  if (lock === undefined) throw new Error('Missing upgrade lock');
  const previous = migrationsUpTo(file.slice(0, -4), { inclusive: false });
  const scratch = await createScratchDatabase(inject('databaseUrl'));
  const observer = createDb(scratch.url, { max: 1 });
  const reader = createDb(scratch.url, { max: 1 });
  const upgrade = createDb(scratch.url, { max: 1 });
  try {
    await runMigrations(observer, { migrationsFolder: previous });
    const [readerPid, upgradePid] = await Promise.all(
      [reader, upgrade].map(async (db) => {
        const [row] = await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        if (row === undefined) throw new Error('Missing backend PID');
        return row.pid;
      }),
    );
    if (readerPid === undefined || upgradePid === undefined) throw new Error('Missing PID');
    await reader.execute(sql`BEGIN`);
    await reader.execute(sql`SELECT 1 FROM public.expert_step_results LIMIT 1`);
    const locked = upgrade.transaction((tx) => tx.execute(sql.raw(lock)));
    void locked.catch(() => {});
    await untilBlocked(observer, upgradePid, readerPid);

    const read = reader
      .execute(sql`SELECT 1 FROM public.assessment_attempts LIMIT 1`)
      .then(() => 'read' as const);
    expect(await settledOrBlocked(read, observer, readerPid, upgradePid)).toBe('settled');
    expect(await read).toBe('read');
    await reader.execute(sql`COMMIT`);
    await locked;
  } finally {
    await Promise.all([observer, reader, upgrade].map((db) => db.$client.end({ timeout: 1 })));
    await scratch.drop();
    rmSync(previous, { recursive: true, force: true });
  }
});
