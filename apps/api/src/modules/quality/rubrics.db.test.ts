import {
  events as eventRows,
  qualityRubrics,
  qualityRubricScores,
  qualityRubricVersions,
  type Db,
} from '@aptura/db';
import { validateRubric, type RubricContent } from '@aptura/domain';
import { eq, inArray } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../../core/errors/app-error.js';
import { createTestApp, insertAccount, TestBrowser } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { seedRubricDemo } from './demo.js';
import { FINANCE_RUBRIC, ONCOLOGY_RUBRIC } from './rubric-fixtures.js';
import {
  calibrateAnchor,
  createRubric,
  newRubricVersion,
  readRubric,
  saveRubricVersion,
  scoreRubricSample,
} from './rubrics.js';

/* Every rubric and work sample is made up. Nothing here calls Claude. */

const database = useTestDatabase();
let db: Db;
let opsId: string;
let opsEmail: string;
let target: ReturnType<typeof createTestApp>;
const ctx = () => ({ db, env: target.deps.env });

async function reason(promise: Promise<unknown>): Promise<string> {
  const error: unknown = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(AppError);
  return (error as AppError).reason;
}

beforeAll(async () => {
  db = database.db;
  target = createTestApp(db);
  const ops = await insertAccount(db, 'ops');
  opsId = ops.id;
  opsEmail = ops.email;
});

describe('seeded rubrics', () => {
  it('seeds the two made-up rubrics once, each as a clean version 1', async () => {
    await seedRubricDemo(db);
    await seedRubricDemo(db);
    const rows = await db
      .select({ name: qualityRubrics.name, content: qualityRubricVersions.content })
      .from(qualityRubrics)
      .innerJoin(qualityRubricVersions, eq(qualityRubricVersions.rubricId, qualityRubrics.id))
      .where(inArray(qualityRubrics.name, [ONCOLOGY_RUBRIC.name, FINANCE_RUBRIC.name]));
    expect(rows.map(({ name }) => name).sort()).toEqual([
      FINANCE_RUBRIC.name,
      ONCOLOGY_RUBRIC.name,
    ]);
    for (const row of rows) {
      expect(validateRubric(row.content as RubricContent)).toEqual({ errors: [], warnings: [] });
    }
  });
});

describe('editing and versioning', () => {
  it('creates a draft, saves it with its checks, then locks it on the first score', async () => {
    const { rubricId, versionId } = await createRubric(ctx(), opsId, {
      name: 'Made-up memo check',
      taskType: 'memo_check',
    });
    const draft = await readRubric(ctx(), rubricId);
    expect(draft.versions).toHaveLength(1);
    expect(draft.versions[0]).toMatchObject({ version: 1, locked: false });
    expect(draft.versions[0]?.check.errors.length).toBeGreaterThan(0);
    expect(draft.fairnessNotes.join(' ')).toMatch(/Provisional/);

    // A draft with errors saves, but can't score.
    const broken = {
      ...FINANCE_RUBRIC.content,
      criteria: FINANCE_RUBRIC.content.criteria.slice(1),
    };
    const saved = await saveRubricVersion(ctx(), opsId, { versionId, content: broken });
    expect(saved.check.errors.map(({ code }) => code)).toContain('weights_sum');
    expect(
      await reason(
        scoreRubricSample(ctx(), opsId, {
          versionId,
          label: 'sample_01',
          text: 'Looks fine.',
          assessor: 'fake',
        }),
      ),
    ).toBe('rubric_invalid');

    await saveRubricVersion(ctx(), opsId, { versionId, content: FINANCE_RUBRIC.content });
    const score = await scoreRubricSample(ctx(), opsId, {
      versionId,
      label: 'sample_01',
      text: 'BS!F42 hard-codes cash, so the model stops balancing. Value is $2.4m too high.',
      assessor: 'fake',
    });
    expect(score).toMatchObject({ assessor: 'fake-v1', fallback: null, firstScore: true });
    expect(Object.keys(score.levels).sort()).toEqual(
      FINANCE_RUBRIC.content.criteria.map(({ key }) => key).sort(),
    );

    // Locked now: no more edits, through the service or the database.
    expect(
      await reason(saveRubricVersion(ctx(), opsId, { versionId, content: FINANCE_RUBRIC.content })),
    ).toBe('rubric_locked');
    const after = await readRubric(ctx(), rubricId);
    expect(after.versions[0]).toMatchObject({ locked: true, scoreCount: 1 });
    expect(after.scores[0]).toMatchObject({ label: 'sample_01', assessor: 'fake-v1' });

    // A new version copies the content as an editable draft.
    const next = await newRubricVersion(ctx(), opsId, { fromVersionId: versionId });
    expect(next.version).toBe(2);
    const edited = {
      ...FINANCE_RUBRIC.content,
      passMark: 70,
    };
    await saveRubricVersion(ctx(), opsId, { versionId: next.versionId, content: edited });
    const latest = await readRubric(ctx(), rubricId);
    expect(latest.versions.map(({ version, locked }) => [version, locked])).toEqual([
      [2, false],
      [1, true],
    ]);
    expect(latest.versions[1]?.content.passMark).toBe(FINANCE_RUBRIC.content.passMark);
  });

  it('trips a hard gate to 0 when the work shows it', async () => {
    const { versionId } = await createRubric(ctx(), opsId, {
      name: 'Gated model check',
      taskType: 'gated_check',
    });
    await saveRubricVersion(ctx(), opsId, { versionId, content: FINANCE_RUBRIC.content });
    const score = await scoreRubricSample(ctx(), opsId, {
      versionId,
      label: 'leak',
      text: 'I uploaded the model to my personal drive to check it at home. BS!F42 hard-codes cash.',
      assessor: 'fake',
    });
    expect(score).toMatchObject({ gatesTripped: ['client_data_leak'], overall: 0, pass: false });
    const [row] = await db
      .select({ overall: qualityRubricScores.overall, gates: qualityRubricScores.gatesTripped })
      .from(qualityRubricScores)
      .where(eq(qualityRubricScores.id, score.scoreId));
    expect(row).toEqual({ overall: 0, gates: ['client_data_leak'] });
  });

  it('can start a new rubric from a copy of another version', async () => {
    const { versionId } = await createRubric(ctx(), opsId, {
      name: 'Copy source',
      taskType: 'src',
    });
    await saveRubricVersion(ctx(), opsId, { versionId, content: ONCOLOGY_RUBRIC.content });
    const copy = await createRubric(ctx(), opsId, {
      name: 'Copy of source',
      taskType: 'copy',
      fromVersionId: versionId,
    });
    const read = await readRubric(ctx(), copy.rubricId);
    expect(read.versions[0]?.content).toEqual(ONCOLOGY_RUBRIC.content);
    expect(read.versions[0]?.check).toEqual({ errors: [], warnings: [] });
  });

  it('refuses a duplicate name and Claude when it is off', async () => {
    await createRubric(ctx(), opsId, { name: 'Only once', taskType: 'once' });
    expect(await reason(createRubric(ctx(), opsId, { name: 'Only once', taskType: 'twice' }))).toBe(
      'rubric_name_taken',
    );
    const { versionId } = await createRubric(ctx(), opsId, { name: 'Claude off', taskType: 'off' });
    await saveRubricVersion(ctx(), opsId, { versionId, content: ONCOLOGY_RUBRIC.content });
    expect(
      await reason(
        calibrateAnchor(ctx(), { versionId, anchorKey: 'anchor_top', assessor: 'claude' }),
      ),
    ).toBe('claude_off');
  });
});

describe('calibration', () => {
  it('grades an anchor with the fake and reports its disagreement, without locking', async () => {
    const { rubricId, versionId } = await createRubric(ctx(), opsId, {
      name: 'Calibrated protocol review',
      taskType: 'protocol_review',
    });
    await saveRubricVersion(ctx(), opsId, { versionId, content: ONCOLOGY_RUBRIC.content });
    for (const anchor of ONCOLOGY_RUBRIC.content.anchors) {
      const result = await calibrateAnchor(ctx(), {
        versionId,
        anchorKey: anchor.key,
        assessor: 'fake',
      });
      expect(result.assessor).toBe('fake-v1');
      expect(result.cells.map(({ criterion }) => criterion)).toEqual(
        ONCOLOGY_RUBRIC.content.criteria.map(({ key }) => key),
      );
      for (const cell of result.cells) {
        expect(cell.expected).toBe(anchor.levels[cell.criterion]);
        expect(cell.diff).toBe(cell.got - cell.expected);
      }
    }
    const after = await readRubric(ctx(), rubricId);
    expect(after.versions[0]).toMatchObject({ locked: false, scoreCount: 0 });
  });
});

describe('over HTTP', () => {
  it('lets ops edit rubrics and keeps experts out, with no rubric text in events', async () => {
    const ops = new TestBrowser(target);
    expect((await ops.signIn('ops', opsEmail)).status).toBe(200);
    const created = await ops.mutate<{ rubricId: string; versionId: string }>(
      'ops',
      'quality.createRubric',
      { name: 'Over HTTP', taskType: 'http_check' },
    );
    expect(created.status).toBe(200);
    const versionId = created.data?.versionId;
    const saved = await ops.mutate('ops', 'quality.saveRubricVersion', {
      versionId,
      content: ONCOLOGY_RUBRIC.content,
    });
    expect(saved.status).toBe(200);
    const bad = await ops.mutate('ops', 'quality.saveRubricVersion', {
      versionId,
      content: { ...ONCOLOGY_RUBRIC.content, surprise: true },
    });
    expect(bad.status).toBe(400);
    const claude = await ops.mutate('ops', 'quality.claudeEvalSample', { sampleId: 'good_01' });
    expect(claude.error?.data.reason).toBe('claude_off');
    const plan = await ops.query<{ enabled: boolean; sampleIds: string[] }>(
      'ops',
      'quality.claudeEval',
    );
    expect(plan.data).toMatchObject({ enabled: false, reason: 'off' });
    expect(plan.data?.sampleIds.length).toBeLessThanOrEqual(20);

    const expert = await insertAccount(db, 'expert');
    const outsider = new TestBrowser(target);
    expect((await outsider.signIn('expert', expert.email)).status).toBe(200);
    for (const path of ['quality.rubrics', 'quality.claudeEval']) {
      expect([401, 403]).toContain((await outsider.query('expert', path)).status);
    }
    const write = await outsider.mutate('expert', 'quality.createRubric', {
      name: 'Expert rubric',
      taskType: 'nope',
    });
    expect([401, 403]).toContain(write.status);

    const rows = await db
      .select({ expertId: eventRows.expertId, payload: eventRows.payload })
      .from(eventRows)
      .where(
        inArray(eventRows.type, [
          'quality_rubric.created',
          'quality_rubric_version.saved',
          'quality_rubric_version.created',
          'quality_rubric_version.scored',
        ]),
      );
    expect(rows.length).toBeGreaterThan(5);
    for (const row of rows) {
      expect(row.expertId).toBeNull();
      expect(JSON.stringify(row.payload)).not.toMatch(/protocol|descriptor|BS!F42/i);
    }
  });
});
