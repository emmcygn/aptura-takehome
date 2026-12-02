import { expertAvailability } from '@aptura/db';
import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentResultBaselines,
  assessments,
  assessmentVersions,
  credentialReviews,
  events,
  expertProfiles,
  expertStepResults,
  jobs,
  jobSteps,
  newId,
  profileFields,
  projectAssignments,
  projectMatchRules,
  projects,
  talentProfiles,
  users,
  type ApplicationStatus,
  type Db,
  type TestStepKind,
} from '@aptura/db';
import { and, eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../core/logger.js';
import type { Requirement } from '../../talent/requirements.js';
import { coreTags, UNKNOWN_SOURCE } from '../../talent/shared.js';
import { TERMS } from '../../talent/taxonomy/index.js';
import type { FactSource, SourcedTag } from '../../talent/types.js';
import type { MatchPage, MatchRow, MatchRulesView } from '../../talent/match/views.js';
import { createTestApp, insertAccount, TestBrowser } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { lockRace } from '../../testing/lock-race.js';
import { decodeCursor, encodeCursor, type MatchCursor } from './cursor.js';
import { loadCandidateIds, loadCandidates, readSavedRules } from './facts.js';
import { inSnapshot, loadRows, loadScope } from './ranking.js';
import { cleanRequirements } from './rules.js';
import { listMatches, saveRules } from './service.js';

/*
 * Set 1: ranking uses only the skills and fields experts add. The tests that
 * need a CV are in `matching.test.ts`, which stays with Set 2.
 */

const database = useTestDatabase();
let db: Db;
let ops: { id: string; email: string };
let browser: TestBrowser;
let target: ReturnType<typeof createTestApp>;

beforeAll(async () => {
  db = database.db;
  target = createTestApp(db);
  ops = await insertAccount(db, 'ops');
  browser = new TestBrowser(target);
  await browser.signIn('ops', ops.email);
});

const AT = '2026-10-01T12:00:00.000Z';
const QUOTE = 'PRIVATE SYNTHETIC QUOTE';
const entered: FactSource = { ...UNKNOWN_SOURCE, origin: 'expert' };
const fromCv: FactSource = {
  origin: 'cv',
  parseId: '00000000-0000-4000-8000-000000000001',
  checkedAt: null,
  confidence: 0.8,
  strength: 'claimed',
  evidence: [{ start: 0, end: QUOTE.length, quote: QUOTE, context: 'skills' }],
};
const tags = (values: string[], source: FactSource = entered): SourcedTag[] =>
  values.map((value) => ({ value, source }));

async function makeProject(skills: string[] = ['financial modelling'], domains = ['finance']) {
  const id = newId();
  await db.insert(projects).values({
    id,
    name: 'Model review',
    status: 'active',
    requiredSkills: skills,
    requiredDomains: domains,
    createdBy: ops.id,
  });
  return id;
}

async function apply(expertId: string, status: ApplicationStatus) {
  const [job] = await db
    .insert(jobs)
    .values({ title: 'Reviewer', description: 'Review models.', createdBy: ops.id })
    .returning({ id: jobs.id });
  if (job === undefined) throw new Error('no job');
  const now = new Date();
  await db.insert(applications).values({
    expertId,
    jobId: job.id,
    status,
    submittedAt: status === 'draft' ? null : now,
    decidedAt: status === 'declined' ? now : null,
    withdrawnAt: status === 'withdrawn' ? now : null,
  });
}

/** Saves the terms, and the core column that goes with them unless one is given. */
async function saveTags(
  expertId: string,
  field: 'skills' | 'domains',
  value: SourcedTag[],
  column = coreTags(value),
) {
  await db
    .insert(profileFields)
    .values({ expertId, field, value, protected: true })
    .onConflictDoUpdate({
      target: [profileFields.expertId, profileFields.field],
      set: { value },
    });
  await db
    .update(expertProfiles)
    .set({ [field]: column })
    .where(eq(expertProfiles.userId, expertId));
}

async function makeExpert(
  skills: SourcedTag[] = [],
  status: ApplicationStatus | null = 'ready',
  domains = tags(['finance']),
) {
  const { id } = await insertUser(db, 'expert');
  await db.insert(talentProfiles).values({ expertId: id, revision: 1 });
  await saveTags(id, 'skills', skills);
  await saveTags(id, 'domains', domains);
  await db
    .update(expertProfiles)
    .set({ weeklyHoursAvailable: 20 })
    .where(eq(expertProfiles.userId, id));
  if (status !== null) await apply(id, status);
  return id;
}

const list = (projectId: string, input: Record<string, unknown> = {}) =>
  browser.query<MatchPage>('ops', 'matching.list', {
    projectId,
    group: 'ranked',
    includePipeline: false,
    limit: 50,
    ...input,
  });
const getRules = (projectId: string) =>
  browser.query<MatchRulesView>('ops', 'matching.getRules', { projectId });
const tagsOf = async (projectId: string) =>
  (await getRules(projectId)).data?.items.map((item) => ('tag' in item ? item.tag : null));
const rulesRows = (projectId: string) =>
  db.select().from(projectMatchRules).where(eq(projectMatchRules.projectId, projectId));
const eventRows = (projectId: string) =>
  db.select().from(events).where(eq(events.subjectId, projectId));

async function rowOf(
  projectId: string,
  expertId: string,
  input: Record<string, unknown> = {},
): Promise<MatchRow | undefined> {
  for (let cursor: string | undefined; ;) {
    const page = await list(projectId, { ...input, ...(cursor === undefined ? {} : { cursor }) });
    if (page.data === undefined) throw new Error(page.raw);
    const row = page.data.rows.find((candidate) => candidate.expertId === expertId);
    if (row !== undefined || page.data.nextCursor === null) return row;
    cursor = page.data.nextCursor;
  }
}

const rule = (value: Record<string, unknown>) => ({ id: newId(), ...value }) as Requirement;
const skillRule = (tag: string, importance: 'required' | 'preferred' = 'required') =>
  rule({ kind: 'skill', tag, importance });

async function assessmentFor(projectId: string) {
  const assessmentId = newId();
  const versionId = newId();
  const jobId = newId();
  await db.insert(assessments).values({
    id: assessmentId,
    kind: 'quiz',
    title: 'Synthetic test',
    status: 'active',
    createdBy: ops.id,
  });
  await db.insert(assessmentVersions).values({
    id: versionId,
    assessmentId,
    version: 1,
    content: { questions: [] },
    passScore: 70,
    maxAttempts: null,
    publishedAt: new Date('2026-01-01T00:00:00Z'),
    createdBy: ops.id,
  });
  await db.insert(jobs).values({
    id: jobId,
    projectId,
    title: 'Reviewer',
    description: 'Review models.',
    createdBy: ops.id,
  });
  const steps = { assessment: newId(), project_test: newId() };
  await db.insert(jobSteps).values([
    { id: steps.assessment, jobId, position: 1, kind: 'assessment', assessmentId },
    { id: steps.project_test, jobId, position: 2, kind: 'project_test', assessmentId },
  ]);
  await db
    .update(jobs)
    .set({ status: 'published', publishedAt: new Date('2026-01-01T00:00:00Z') })
    .where(eq(jobs.id, jobId));
  return { assessmentId, versionId, jobId, steps, projectId };
}

const instant = (value: string) => sql`${value}::timestamptz`;

async function baseline(
  expertId: string,
  assessmentId: string,
  kind: TestStepKind,
  score: number,
  {
    decidedAt = '2026-02-01T00:00:00.000000Z',
    expiresAt,
    save = true,
  }: { decidedAt?: string; expiresAt?: string; save?: boolean } = {},
) {
  const id = newId();
  const decision = {
    expertId,
    assessmentId,
    kind,
    score,
    status: score >= 70 ? ('passed' as const) : ('failed' as const),
    decidedAt: instant(decidedAt),
    expiresAt: expiresAt === undefined ? null : instant(expiresAt),
  };
  await db
    .insert(assessmentResultBaselines)
    .values({ ...decision, id, updatedAt: decision.decidedAt });
  if (save) await db.insert(expertStepResults).values({ ...decision, sourceBaselineId: id });
  return { ...decision, sourceBaselineId: id };
}

async function addDecision(
  expertId: string,
  assessment: Awaited<ReturnType<typeof assessmentFor>>,
  kind: TestStepKind,
  score: number,
) {
  const { assessmentId, versionId, jobId, steps, projectId } = assessment;
  const id = newId();
  const applicationId = newId();
  const applicationStepId = newId();
  await db.insert(applications).values({ id: applicationId, expertId, jobId });
  await db
    .insert(applicationSteps)
    .values({ id: applicationStepId, applicationId, jobId, jobStepId: steps[kind] });
  const decidedAt = new Date('2026-03-01T00:00:00Z');
  await db.insert(assessmentAttempts).values({
    id,
    expertId,
    assessmentId,
    assessmentVersionId: versionId,
    projectId,
    applicationId,
    applicationStepId,
    attemptNumber: 1,
    status: 'graded',
    startedAt: decidedAt,
    submittedAt: decidedAt,
    gradedAt: decidedAt,
    endedAt: decidedAt,
    endReason: 'handed_in',
    passed: score >= 70,
    finalScore: score,
  });
  return { id, decidedAt };
}

describe('newest assessment decisions', () => {
  it('refuses page two when an expired decision acquires its saved match', async () => {
    const projectId = await makeProject();
    const { assessmentId } = await assessmentFor(projectId);
    const person = await makeExpert();
    await makeExpert();
    const projection = await baseline(person, assessmentId, 'assessment', 90, {
      expiresAt: '2026-02-02T00:00:00.000000Z',
      save: false,
    });
    const before = await rowOf(projectId, person);
    expect(before?.reasons).toContainEqual(
      expect.objectContaining({ detail: 'No result recorded' }),
    );
    const cursor = (await list(projectId, { limit: 1 })).data?.nextCursor;
    expect(cursor).toEqual(expect.any(String));
    await db.insert(expertStepResults).values(projection);
    expect(await rowOf(projectId, person)).toEqual(before);
    expect((await list(projectId, { limit: 1, cursor })).error?.data.reason).toBe(
      'results_changed',
    );
  });
  it('refuses page two when a new original decision leaves every score unknown', async () => {
    const projectId = await makeProject();
    const assessment = await assessmentFor(projectId);
    const person = await makeExpert();
    await makeExpert();
    const before = await rowOf(projectId, person);
    expect(before?.reasons).toContainEqual(
      expect.objectContaining({ detail: 'No result recorded' }),
    );
    const cursor = (await list(projectId, { limit: 1 })).data?.nextCursor;
    expect(cursor).toEqual(expect.any(String));
    await addDecision(person, assessment, 'project_test', 20);
    expect(await rowOf(projectId, person)).toEqual(before);
    expect((await list(projectId, { limit: 1, cursor })).error?.data.reason).toBe(
      'results_changed',
    );
  });
  it.each([
    ['assessment', 90, 20],
    ['assessment', 20, 90],
    ['project_test', 90, 20],
  ] as const)(
    'replaces a saved %s assessment score of %s only when the newer %s is saved',
    async (kind, old, score) => {
      const projectId = await makeProject(['valuation'], []);
      const assessment = await assessmentFor(projectId);
      const { assessmentId } = assessment;
      const [person, control] = [
        await makeExpert(tags(['valuation'])),
        await makeExpert(tags(['valuation'])),
      ];
      const neutral = await rowOf(projectId, control);
      await baseline(person, assessmentId, 'assessment', old);
      const oldRow = await rowOf(projectId, person);
      expect(oldRow?.reasons.some(({ detail }) => detail.includes(`${old} out of 100`))).toBe(true);
      const cursor = (await list(projectId, { limit: 1 })).data?.nextCursor;
      expect(cursor).toEqual(expect.any(String));
      const { id, decidedAt } = await addDecision(person, assessment, kind, score);
      expect((await list(projectId, { limit: 1, cursor })).error?.data.reason).toBe(
        'results_changed',
      );

      const verify = async (detail: string, expectedScore?: number) => {
        const row = await rowOf(projectId, person);
        expect(row?.reasons).toContainEqual(expect.objectContaining({ detail }));
        if (expectedScore !== undefined) expect(row?.score).toBe(expectedScore);
        expect(row?.reasons.some((reason) => reason.detail.includes(`${old} out of 100`))).toBe(
          false,
        );
        const seam = await target.deps.seams.matching.rank({ projectId, limit: 50 });
        expect(seam.find((item) => item.expertId === person)).toEqual({
          expertId: person,
          score: row?.score,
          reasons: row?.reasons,
        });
        expect(
          (await browser.query('ops', 'matching.rank', { projectId, limit: 50 })).data,
        ).toEqual(seam);
        return row;
      };
      if (!neutral) throw new Error('Missing fixture expert');
      await verify('No result recorded', neutral.score);
      const projection = {
        score,
        status: score >= 70 ? ('passed' as const) : ('failed' as const),
        decidedAt,
        sourceAttemptId: id,
        sourceBaselineId: null,
      };
      if (kind === 'assessment') {
        await db
          .update(expertStepResults)
          .set(projection)
          .where(
            and(
              eq(expertStepResults.expertId, person),
              eq(expertStepResults.assessmentId, assessmentId),
            ),
          );
      } else {
        await db
          .insert(expertStepResults)
          .values({ expertId: person, assessmentId, kind, ...projection });
      }
      const updated = await verify(`${score} out of 100 (${projection.status})`);
      expect(updated?.score).not.toBe(neutral.score);
      await db
        .update(assessmentAttempts)
        .set({ finalScore: score + 1 })
        .where(eq(assessmentAttempts.id, id));
      await verify('No result recorded', neutral.score);
    },
  );

  it.each(['assessment', 'project_test'] as const)(
    'does not fall back when the newer %s pass is expired or future',
    async (kind) => {
      const projectId = await makeProject();
      const { assessmentId } = await assessmentFor(projectId);
      for (const future of [false, true]) {
        const person = await makeExpert(tags(['financial modelling']));
        await baseline(
          person,
          assessmentId,
          kind === 'assessment' ? 'project_test' : 'assessment',
          90,
        );
        await baseline(
          person,
          assessmentId,
          kind,
          95,
          future
            ? { decidedAt: '2099-01-01T00:00:00.000000Z' }
            : {
                decidedAt: '2026-03-01T00:00:00.000000Z',
                expiresAt: '2026-03-02T00:00:00.000000Z',
              },
        );
        const row = await rowOf(projectId, person);
        expect(row?.reasons).toContainEqual(
          expect.objectContaining({ detail: 'No result recorded' }),
        );
        expect(row?.reasons.some(({ detail }) => detail.includes('out of 100'))).toBe(false);
      }
    },
  );

  it('uses exact start and expiry boundaries and a fixed number of reads per candidate batch', async () => {
    const projectId = await makeProject();
    const { assessmentId } = await assessmentFor(projectId);
    const asOf = '2026-04-01T00:00:00.000001Z';
    const experts: string[] = [];
    const expected: boolean[] = [];
    for (const timing of ['2026-04-01T00:00:00.000000Z', asOf, '2026-04-01T00:00:00.000002Z']) {
      for (const boundary of ['start', 'expiry']) {
        const person = await makeExpert();
        experts.push(person);
        await baseline(
          person,
          assessmentId,
          'assessment',
          90,
          boundary === 'start' ? { decidedAt: timing } : { expiresAt: timing },
        );
        expected.push(boundary === 'start' ? timing <= asOf : timing > asOf);
      }
    }
    await inSnapshot(db, async (tx) => {
      const scope = await loadScope(tx, { projectId, asOf, includePipeline: false });
      const selects = vi.spyOn(tx, 'select');
      const executes = vi.spyOn(tx, 'execute');
      await loadCandidates(tx, scope, experts.slice(0, 1));
      const counts = [selects.mock.calls.length, executes.mock.calls.length];
      selects.mockClear();
      executes.mockClear();
      const rows = await loadRows(tx, scope, experts, 0);
      // Plus one read of availability for the whole page, whatever its size.
      expect([selects.mock.calls.length, executes.mock.calls.length]).toEqual([
        (counts[0] ?? 0) + 1,
        counts[1],
      ]);
      // One raw read for quality tiers (past performance), the same for any batch size.
      expect(counts).toEqual([4, 1]);
      expect(
        rows.map((row) => row.reasons.some(({ detail }) => detail === '90 out of 100 (passed)')),
      ).toEqual(expected);
    });
  });
});

describe('ranking', () => {
  it('invalidates paging when only the number of ignored project tags changes', async () => {
    const projectId = await makeProject(['valuation'], []);
    await makeExpert();
    await makeExpert();
    const first = (await list(projectId, { limit: 1 })).data;
    expect(first?.rules.ignored).toBe(0);
    expect(first?.nextCursor).toEqual(expect.any(String));
    await db
      .update(projects)
      .set({ requiredSkills: ['valuation', 'zzz synthetic unlisted skill'] })
      .where(eq(projects.id, projectId));
    expect(
      (await list(projectId, { limit: 1, cursor: first?.nextCursor })).error?.data.reason,
    ).toBe('results_changed');
    expect((await list(projectId, { limit: 1 })).data?.rules.ignored).toBe(1);
  });
  it('uses one project identity for rules, assignments, rank and paging in either case', async () => {
    const projectId = await makeProject();
    const upper = projectId.toUpperCase();
    const assigned = await makeExpert();
    await makeExpert();
    await makeExpert();
    await db
      .insert(projectAssignments)
      .values({ projectId, expertId: assigned, assignedBy: ops.id });
    for (const revision of [0, 1]) {
      const rules = (await getRules(projectId)).data;
      expect(rules?.revision).toBe(revision);
      expect((await getRules(upper)).data).toEqual(rules);
      const first = (await list(projectId, { limit: 1 })).data;
      const other = (await list(upper, { limit: 1 })).data;
      expect(first?.rules).toEqual(rules);
      expect(other?.rules).toEqual(rules);
      expect(other?.project.id).toBe(projectId);
      expect(other?.rows).toEqual(first?.rows);
      for (const [id, cursor] of [
        [upper, first?.nextCursor],
        [projectId, other?.nextCursor],
      ] as const) {
        expect(cursor).toEqual(expect.any(String));
        const next = await list(id, { limit: 1, cursor });
        expect(next.data?.rows[0]?.position).toBe(2);
        expect(next.data?.rules).toEqual(rules);
      }
      expect((await rowOf(upper, assigned, { group: 'excluded' }))?.checks).toContainEqual(
        expect.objectContaining({ key: 'already_assigned', state: 'fail' }),
      );
      const ranked = await target.deps.seams.matching.rank({ projectId });
      expect(await target.deps.seams.matching.rank({ projectId: upper })).toEqual(ranked);
      expect((await browser.query('ops', 'matching.rank', { projectId: upper })).data).toEqual(
        ranked,
      );
      expect((await browser.query('ops', 'matching.rank', { projectId })).data).toEqual(ranked);
      if (revision === 0) {
        expect(
          (
            await browser.mutate('ops', 'matching.saveRules', {
              projectId: upper,
              expectedRevision: 0,
              items: [rule({ kind: 'min_weekly_hours', value: 5 })],
            })
          ).data,
        ).toEqual({ revision: 1 });
      }
    }
  });
  it('scores a skill the expert added, and says who added it', async () => {
    const projectId = await makeProject();
    const added = await makeExpert(tags(['financial modelling']));
    const missing = await makeExpert();
    const [best, gap] = [await rowOf(projectId, added), await rowOf(projectId, missing)];
    expect(best?.position).toBeLessThan(gap?.position ?? 0);
    expect(best?.score).toBeGreaterThan(gap?.score ?? 100);
    expect(best?.reasons).toContainEqual({
      label: 'Financial modelling',
      detail: 'Exact match. Added by the expert, not checked by Aptura',
      weight: 44.4,
    });
    expect(gap?.reasons).toContainEqual({
      label: 'Financial modelling',
      detail: 'No matching skill',
      weight: 0,
    });
    for (const row of [best, gap]) {
      const tenths = (value: number) => Math.round(value * 10);
      const sum = (values: number[]) => values.reduce((total, value) => total + tenths(value), 0);
      expect(sum(row?.reasons.map(({ weight }) => weight) ?? [])).toBe(tenths(row?.score ?? -1));
      expect(sum(row?.parts.map(({ points }) => points ?? 0) ?? [])).toBe(tenths(row?.score ?? -1));
    }
  });

  it('counts an added term that could be personal, and a more specific one', async () => {
    const projectId = await makeProject(['nursing'], []);
    const nursing = await makeExpert(tags(['nursing']), 'ready', []);
    expect((await rowOf(projectId, nursing))?.reasons).toContainEqual({
      label: 'Nursing',
      detail: 'Exact match. Added by the expert, not checked by Aptura',
      weight: 57.2,
    });

    const narrower = TERMS.find(({ kind, broader }) => kind === 'skill' && broader.length > 0);
    const broader = TERMS.find(({ id }) => id === narrower?.broader[0]);
    if (narrower === undefined || broader === undefined) throw new Error('no more specific skill');
    const general = await makeProject([broader.label], []);
    const person = await makeExpert(tags([narrower.label]), 'ready', []);
    const row = await rowOf(general, person);
    expect(row?.reasons).toContainEqual({
      label: expect.any(String),
      detail: expect.stringMatching(
        /is more specific\. Added by the expert, not checked by Aptura$/,
      ),
      weight: 57.2,
    });
  });

  it.each<[string, SourcedTag[], string[] | undefined]>([
    ['from a CV, not confirmed', tags(['financial modelling'], fromCv), undefined],
    [
      'from a CV, with work',
      tags(['financial modelling'], { ...fromCv, strength: 'attributed' }),
      undefined,
    ],
    [
      'from a CV, marked as confirmed',
      tags(['financial modelling'], { ...fromCv, checkedAt: AT }),
      undefined,
    ],
    ['dismissed', tags(['financial modelling'], { ...fromCv, removedAt: AT }), undefined],
    [
      'added, then removed',
      tags(['financial modelling'], { ...entered, removedAt: AT }),
      undefined,
    ],
    ['of unknown origin', tags(['financial modelling'], UNKNOWN_SOURCE), undefined],
    ['added, but not in the core profile', tags(['financial modelling']), []],
    ['only in the core profile', [], ['financial modelling']],
  ])(
    'gives exactly the same responses with and without a skill that’s %s',
    async (_why, hidden, column) => {
      const projectId = await makeProject();
      const person = await makeExpert();
      const other = await makeExpert();
      const responses = async () => {
        const [first, all, needsChecking, excluded] = [
          await list(projectId, { limit: 1 }),
          await list(projectId),
          await list(projectId, { group: 'needs_checking' }),
          await list(projectId, { group: 'excluded' }),
        ];
        const cursor = first.data?.nextCursor ?? '';
        const { digest } = decodeCursor(target.deps.env, cursor, {
          projectId,
          group: 'ranked',
          includePipeline: false,
          limit: 1,
        });
        return {
          cursor,
          // The time differs on every request, and the cursor contains it.
          shown: {
            digest,
            pages: [all, needsChecking, excluded].map(({ status, data }) => ({
              status,
              data: { ...data, asOf: null },
            })),
            row: await rowOf(projectId, person),
            seam: await target.deps.seams.matching.rank({ projectId, limit: 50 }),
          },
        };
      };
      const before = await responses();
      expect(before.shown.row).toMatchObject({ expertId: person });
      expect(await rowOf(projectId, other)).toBeDefined();

      await saveTags(person, 'skills', hidden, column);
      const after = await responses();
      expect(after.shown).toEqual(before.shown);
      // Page 2 still follows page 1, so paging doesn't show a private change either.
      expect((await list(projectId, { limit: 1, cursor: before.cursor })).status).toBe(200);
      expect(JSON.stringify(after.shown)).not.toContain(QUOTE);
    },
  );

  it('keeps paging when only the order or details of shared skills change', async () => {
    const projectId = await makeProject();
    const person = await makeExpert(tags(['excel', 'python']));
    await makeExpert();
    const cursor = (await list(projectId, { limit: 1 })).data?.nextCursor;
    const details = { ...fromCv, origin: 'expert' as const, checkedAt: AT };
    for (const saved of [
      tags(['python', 'excel']),
      tags(['excel', 'python'], details),
      [...tags(['python'], details), ...tags(['java'], fromCv), ...tags(['excel'])],
    ]) {
      await saveTags(person, 'skills', saved);
      expect((await list(projectId, { limit: 1, cursor })).status).toBe(200);
    }
    await saveTags(person, 'skills', tags(['excel']));
    expect((await list(projectId, { limit: 1, cursor })).error?.data.reason).toBe(
      'results_changed',
    );
  });

  it('uses nothing else from the profile, and never returns a headline or CV details', async () => {
    const projectId = await makeProject();
    const person = await makeExpert(tags(['financial modelling']));
    const before = await rowOf(projectId, person);
    const reordered = [
      ...tags(['excel'], fromCv),
      ...tags(['financial modelling'], { ...entered, checkedAt: AT, strength: 'attributed' }),
    ];
    await saveTags(person, 'skills', reordered);
    await db.insert(profileFields).values([
      {
        expertId: person,
        field: 'years_experience',
        value: { value: 8, source: { ...fromCv, checkedAt: AT } },
        protected: true,
      },
      {
        expertId: person,
        field: 'credentials',
        value: tags(['cfa'], { ...fromCv, strength: 'attributed' }),
        protected: true,
      },
    ]);
    await db
      .update(expertProfiles)
      .set({ headline: 'Data Analyst', summary: 'Synthetic summary', yearsExperience: 8 })
      .where(eq(expertProfiles.userId, person));
    const after = await rowOf(projectId, person);
    expect(after).toEqual(before);
    expect(after).not.toHaveProperty('headline');
    for (const check of after?.checks ?? []) {
      expect(Object.keys(check).sort()).toEqual(['key', 'label', 'state']);
    }
  });

  it('gives other strands the same order and scores', async () => {
    const projectId = await makeProject(['valuation']);
    await makeExpert(tags(['valuation']));
    const page = (await list(projectId, { limit: 5 })).data;
    const ranked = await target.deps.seams.matching.rank({ projectId, limit: 5 });
    expect(ranked).toEqual(
      page?.rows.map(({ expertId, score, reasons }) => ({ expertId, score, reasons })),
    );
    expect((await list(newId())).error?.data.reason).toBe('project_not_found');
  });

  it('only considers people who finished onboarding, unless ops asks for more', async () => {
    const projectId = await makeProject();
    const inProgress = await makeExpert([], 'onboarding');
    expect(await rowOf(projectId, inProgress)).toBeUndefined();
    expect(await rowOf(projectId, inProgress, { includePipeline: true })).toMatchObject({
      onboarded: false,
    });
    for (const status of ['draft', 'declined', 'withdrawn', null] as const) {
      const other = await makeExpert([], status);
      for (const group of ['ranked', 'needs_checking', 'excluded']) {
        expect(
          await rowOf(projectId, other, { group, includePipeline: true }),
          `${status ?? 'no application'} in ${group}`,
        ).toBeUndefined();
      }
    }
  });

  it('leaves out an expert who is not available right now, unless ops asks to include them', async () => {
    const projectId = await makeProject();
    const expert = await makeExpert(tags(['financial modelling']));
    expect(await rowOf(projectId, expert)).toMatchObject({ availability: { status: 'available' } });
    await db
      .insert(expertAvailability)
      .values({ expertId: expert, unavailable: true, returnsOn: '2099-01-01' });
    expect(await rowOf(projectId, expert)).toBeUndefined();
    const flagged = await rowOf(projectId, expert, { includeUnavailable: true });
    expect(flagged).toMatchObject({
      availability: { status: 'unavailable', returnsOn: '2099-01-01' },
    });
    expect(flagged?.reasons.map(({ label }) => label)).toContain('Not available right now');
  });

  it('never ranks someone who is blocked, paused, deactivated or already on the project', async () => {
    const projectId = await makeProject();
    const setUp: Record<string, (id: string) => Promise<unknown>> = {
      pool: (id) =>
        db
          .update(expertProfiles)
          .set({ poolStatus: 'blocked' })
          .where(eq(expertProfiles.userId, id)),
      paused: (id) =>
        db
          .update(expertProfiles)
          .set({ poolStatus: 'paused' })
          .where(eq(expertProfiles.userId, id)),
      account: (id) => db.update(users).set({ status: 'deactivated' }).where(eq(users.id, id)),
      already_assigned: (id) =>
        db.insert(projectAssignments).values({ projectId, expertId: id, assignedBy: ops.id }),
    };
    // Ops sees these exact labels. None says whether someone can be staffed.
    const failed: Record<string, string> = {
      pool: "Pool status isn't active",
      paused: "Pool status isn't active",
      account: 'The account isn’t active.',
      already_assigned: 'Already on this project.',
    };
    for (const [name, change] of Object.entries(setUp)) {
      const person = await makeExpert(tags(['financial modelling']));
      expect((await rowOf(projectId, person))?.checks, name).toEqual([
        { key: 'account', state: 'pass', label: 'The account is active.' },
        { key: 'pool', state: 'pass', label: 'Pool status is active' },
        { key: 'already_assigned', state: 'pass', label: 'Not already on this project.' },
        { key: 'hours', state: 'pass', label: '20 hours available for ranking each week.' },
      ]);
      await change(person);
      expect(await rowOf(projectId, person), name).toBeUndefined();
      expect(await rowOf(projectId, person, { group: 'excluded' }), name).toMatchObject({
        checks: expect.arrayContaining([
          { key: name === 'paused' ? 'pool' : name, state: 'fail', label: failed[name] },
        ]),
      });
      const ranked = await target.deps.seams.matching.rank({ projectId, limit: 50 });
      expect(ranked.map(({ expertId }) => expertId)).not.toContain(person);
    }
  });

  it('leaves out someone who’s been erased from every group, even if their rows are left', async () => {
    const projectId = await makeProject();
    const person = await makeExpert(tags(['financial modelling']));
    expect(await rowOf(projectId, person)).toBeDefined();
    await db.update(users).set({ anonymizedAt: new Date() }).where(eq(users.id, person));
    for (const group of ['ranked', 'needs_checking', 'excluded']) {
      expect(await rowOf(projectId, person, { group, includePipeline: true })).toBeUndefined();
    }
    const ranked = await target.deps.seams.matching.rank({ projectId, limit: 50 });
    expect(ranked.map(({ expertId }) => expertId)).not.toContain(person);
    // Finding people and reading their facts each leave them out.
    const direct = await inSnapshot(db, async (tx, asOf) => {
      const scope = await loadScope(tx, { projectId, includePipeline: true, asOf });
      const ids = await loadCandidateIds(tx, scope, null);
      return { found: ids.includes(person), facts: await loadCandidates(tx, scope, [person]) };
    });
    expect(direct).toEqual({ found: false, facts: [] });
  });

  it('never uses an exit for availability, integrity or an unclear reason', async () => {
    const projectId = await makeProject();
    const past = await makeProject();
    const [person, other] = [await makeExpert(), await makeExpert()];
    const before = await rowOf(projectId, person);
    const exit = (expertId: string, removalReason: 'availability' | 'performance') => ({
      projectId: past,
      expertId,
      status: 'removed' as const,
      removalReason,
      assignedBy: ops.id,
      assignedAt: new Date(0),
      endedAt: new Date(),
    });
    for (const removalReason of ['availability', 'expert_request', 'integrity', 'other'] as const) {
      await db
        .insert(projectAssignments)
        .values({ ...exit(person, 'availability'), removalReason });
    }
    expect((await rowOf(projectId, person))?.score).toBe(before?.score);
    await db.insert(projectAssignments).values(exit(other, 'performance'));
    expect((await rowOf(projectId, other))?.score).toBeLessThan(before?.score ?? 0);
  });

  it('does not change with pay, a name, a place or a time zone', async () => {
    const projectId = await makeProject();
    const person = await makeExpert(tags(['financial modelling']));
    const before = await rowOf(projectId, person);
    await db
      .update(expertProfiles)
      .set({
        hourlyRateMinor: 99_900,
        rateCurrency: 'EUR',
        countryCode: 'FR',
        timezone: 'Europe/Paris',
        linkedinUrl: 'https://example.test/in/someone',
      })
      .where(eq(expertProfiles.userId, person));
    await db.update(users).set({ fullName: 'Another Name' }).where(eq(users.id, person));
    expect(await rowOf(projectId, person)).toEqual({ ...before, name: 'Another Name' });
  });

  it('does not guess the hours of other work', async () => {
    const projectId = await makeProject();
    const person = await makeExpert();
    expect((await rowOf(projectId, person))?.freeHours).toBe(20);
    await db.insert(projectAssignments).values({
      projectId: await makeProject(),
      expertId: person,
      assignedBy: ops.id,
    });
    expect(await rowOf(projectId, person)).toMatchObject({
      freeHours: null,
      checks: expect.arrayContaining([
        {
          key: 'hours',
          state: 'pass',
          label: 'Hours available for ranking aren’t known, and this project has no minimum.',
        },
      ]),
    });

    await saveRules({ db }, ops.id, {
      projectId,
      expectedRevision: 0,
      items: [rule({ kind: 'min_weekly_hours', value: 5 })],
    });
    expect(await rowOf(projectId, person, { group: 'needs_checking' })).toMatchObject({
      checks: expect.arrayContaining([
        {
          key: 'hours',
          state: 'unknown',
          label:
            'Hours available for ranking aren’t known. This project needs at least 5 a week. Ask the expert to update their hours, or change the rule.',
        },
      ]),
    });
    await saveRules({ db }, ops.id, {
      projectId,
      expectedRevision: 1,
      items: [rule({ kind: 'min_weekly_hours', value: 21 })],
    });
    expect(await rowOf(projectId, person, { group: 'excluded' })).toMatchObject({
      freeHours: null,
      checks: expect.arrayContaining([
        {
          key: 'hours',
          state: 'fail',
          label:
            'There aren’t enough hours available for ranking. This project needs at least 21 a week.',
        },
      ]),
    });
  });

  it.each([
    [20, '20 hours available for ranking each week. This project needs at least 21.'],
    [0, 'No hours available for ranking.'],
  ])('says why %s hours don’t meet the minimum', async (weeklyHoursAvailable, label) => {
    const projectId = await makeProject();
    const person = await makeExpert();
    await db
      .update(expertProfiles)
      .set({ weeklyHoursAvailable })
      .where(eq(expertProfiles.userId, person));
    await saveRules({ db }, ops.id, {
      projectId,
      expectedRevision: 0,
      items: [rule({ kind: 'min_weekly_hours', value: 21 })],
    });
    expect(await rowOf(projectId, person, { group: 'excluded' })).toMatchObject({
      freeHours: weeklyHoursAvailable,
      checks: expect.arrayContaining([{ key: 'hours', state: 'fail', label }]),
    });
  });

  it('is for ops only', async () => {
    const expert = await insertAccount(db, 'expert');
    const other = new TestBrowser(target);
    await other.signIn('expert', expert.email);
    const projectId = await makeProject();
    for (const [path, input] of [
      ['matching.list', { projectId, group: 'ranked', includePipeline: false, limit: 5 }],
      ['matching.rank', { projectId }],
      ['matching.getRules', { projectId }],
      ['matching.checkStaffing', { projectId, expertIds: [expert.id] }],
    ] as const) {
      expect((await other.query('expert', path, input)).error?.data.reason, path).toBe(
        'wrong_role',
      );
    }
    const save = { projectId, expectedRevision: 0, items: [] };
    expect((await other.mutate('expert', 'matching.saveRules', save)).error?.data.reason).toBe(
      'wrong_role',
    );
    expect(await rulesRows(projectId)).toEqual([]);
  });
});

describe('one point in time', () => {
  it('ignores changes committed after the snapshot starts', async () => {
    const projectId = await makeProject();
    const person = await makeExpert(tags(['financial modelling']));
    const read = async (during: () => Promise<void>) =>
      inSnapshot(db, async (tx, asOf) => {
        const scope = await loadScope(tx, { projectId, includePipeline: false, asOf });
        await during();
        const [candidate] = await loadCandidates(tx, scope, [person]);
        const ids = await loadCandidateIds(tx, scope, null);
        return {
          skills: candidate?.facts.skills.map(({ value }) => value),
          hours: candidate?.facts.weeklyHours,
          considered: ids.includes(person),
        };
      });

    const during = await read(async () => {
      await db.transaction(async (tx) => {
        await tx
          .update(profileFields)
          .set({ value: [] })
          .where(and(eq(profileFields.expertId, person), eq(profileFields.field, 'skills')));
        await tx
          .update(expertProfiles)
          .set({ skills: [], weeklyHoursAvailable: 1 })
          .where(eq(expertProfiles.userId, person));
        await tx
          .update(applications)
          .set({ status: 'withdrawn', withdrawnAt: new Date() })
          .where(eq(applications.expertId, person));
      });
    });
    expect(during).toEqual({ skills: ['financial modelling'], hours: 20, considered: true });
    expect(await read(() => Promise.resolve())).toEqual({
      skills: [],
      hours: 1,
      considered: false,
    });
  });

  it('stops paging when a shared skill changes, even if the order does not', async () => {
    const projectId = await makeProject();
    const [first] = [await makeExpert(), await makeExpert(), await makeExpert()];
    const page = async (cursor?: string) =>
      list(projectId, { limit: 1, ...(cursor === undefined ? {} : { cursor }) });

    const one = (await page()).data;
    if (one?.nextCursor == null) throw new Error('expected another page');
    const two = (await page(one.nextCursor)).data;
    expect(two?.asOf).toBe(one.asOf);
    expect(two?.rows[0]?.position).toBe(2);
    expect(two?.rows[0]?.expertId).not.toBe(one.rows[0]?.expertId);

    const order = async () => (await list(projectId)).data?.rows.map(({ expertId }) => expertId);
    const before = await order();
    await saveTags(first, 'skills', tags(['python']));
    expect(await order()).toEqual(before);
    expect((await page(one.nextCursor)).error?.data.reason).toBe('results_changed');
  });

  it('refuses a cursor that is altered, stale or from another list', async () => {
    const projectId = await makeProject();
    await makeExpert();
    await makeExpert();
    const { env } = target.deps;
    const scope = { projectId, group: 'ranked', includePipeline: false, limit: 1 } as const;
    const cursor = (await list(projectId, { limit: 1 })).data?.nextCursor ?? '';
    const decoded = decodeCursor(env, cursor, scope);
    const input = { ...scope, cursor };

    const [body, signature] = cursor.split('.');
    const altered = Buffer.from(JSON.stringify({ ...decoded, offset: 9 })).toString('base64url');
    for (const [name, change] of [
      ['altered', { cursor: `${altered}.${signature ?? ''}` }],
      ['unsigned', { cursor: body }],
      ['another page size', { limit: 2 }],
      ['another group', { group: 'excluded' }],
      ['another scope', { includePipeline: true }],
      ['another project', { projectId: await makeProject() }],
    ] as const) {
      const result = await browser.query('ops', 'matching.list', { ...input, ...change });
      expect(result.error?.data.reason, name).toBe('invalid_input');
    }

    const at = (ms: number): MatchCursor => ({
      ...decoded,
      asOf: new Date(Date.now() + ms).toISOString().replace('Z', '000Z'),
    });
    for (const ms of [-31 * 60_000, 5 * 60_000]) {
      const stale = { ...input, cursor: encodeCursor(env, at(ms)) };
      const result = await browser.query('ops', 'matching.list', stale);
      expect(result.error?.data.reason).toBe('results_changed');
    }
  });
});

describe('project rules', () => {
  it('starts from the project’s tags, and shows exactly what was saved', async () => {
    const projectId = await makeProject(['valuation'], ['finance']);
    const before = await getRules(projectId);
    expect(before.data).toMatchObject({ source: 'project', revision: 0, ignored: 0 });
    expect(await tagsOf(projectId)).toEqual(['valuation', 'finance']);
    // The same tag always gets the same ID.
    expect((await getRules(projectId)).data?.items).toEqual(before.data?.items);

    const items = [
      skillRule('valuation', 'preferred'),
      rule({ kind: 'domain', tag: 'finance', importance: 'required' }),
      rule({ kind: 'min_weekly_hours', value: 5 }),
    ];
    const saved = await browser.mutate('ops', 'matching.saveRules', {
      projectId,
      expectedRevision: 0,
      items,
    });
    expect(saved.data).toEqual({ revision: 1 });
    expect((await getRules(projectId)).data).toEqual({
      projectId,
      items,
      source: 'saved',
      revision: 1,
      ignored: 0,
    });
  });

  it('never uses a project tag about who someone is, and says how many it left out', async () => {
    const unknown = ['nigerian citizen', 'under 35', 'kurdish', 'women only'];
    const projectId = await makeProject(
      ['financial modeling', 'financial modelling', ...unknown],
      unknown,
    );
    // Two names for one skill make one rule, so it can't count twice.
    expect(await tagsOf(projectId)).toEqual(['financial modelling']);
    expect((await getRules(projectId)).data?.ignored).toBe(8);
    const matching = await makeExpert(tags(['nigerian citizen']));
    const other = await makeExpert();
    expect((await rowOf(projectId, matching))?.score).toBe((await rowOf(projectId, other))?.score);
  });

  it('ranks by the project tags we know, and never repeats one we don’t', async () => {
    const personal = 'zzz private belief';
    const projectId = await makeProject(['valuation', personal], [personal]);
    await makeExpert(tags(['valuation', personal]));
    await makeExpert();
    const lines: string[] = [];
    const app = createTestApp(db, {
      log: createLogger('api', { write: (line) => lines.push(line) }),
    });
    try {
      const session = new TestBrowser(app);
      for (const [name, cookie] of browser.cookies) session.cookies.set(name, cookie);
      const listed = await session.query<MatchPage>('ops', 'matching.list', {
        projectId,
        group: 'ranked',
        includePipeline: false,
        limit: 1,
      });
      const rules = await session.query<MatchRulesView>('ops', 'matching.getRules', { projectId });
      const ranked = await session.query('ops', 'matching.rank', { projectId });
      expect(listed.data?.rows).toHaveLength(1);
      expect(rules.data).toMatchObject({ items: [{ tag: 'valuation' }], ignored: 2 });
      expect(rules.data?.items).toHaveLength(1);
      expect(ranked.status).toBe(200);
      const cursor = listed.data?.nextCursor ?? '';
      const body = Buffer.from(cursor.split('.')[0] ?? '', 'base64url').toString('utf8');
      expect(body).toContain(projectId);
      const seam = await app.deps.seams.matching.rank({ projectId, limit: 50 });
      for (const shown of [listed.raw, rules.raw, ranked.raw, body, JSON.stringify(seam)]) {
        expect(shown).not.toContain('zzz private');
      }
    } finally {
      await app.app.close();
    }
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('')).not.toContain('zzz private');
  });

  it.each<[string, string[], string[], number, Requirement[] | null]>([
    ['has no tags', [], [], 0, null],
    ['only has tags we don’t know', ['zzz private term'], ['zzz private term'], 2, null],
    ['has an empty list of saved rules', ['valuation'], [], 0, []],
  ])(
    'ranks nobody if a project %s, until ops saves a rule',
    async (_why, skills, domains, ignored, items) => {
      const projectId = await makeProject(skills, domains);
      const person = await makeExpert(tags(['valuation']));
      if (items !== null)
        await saveRules({ db }, ops.id, { projectId, expectedRevision: 0, items });
      const expectedRevision = items === null ? 0 : 1;

      for (const response of [
        ...(await Promise.all(
          ['ranked', 'needs_checking', 'excluded'].map((group) => list(projectId, { group })),
        )),
        await browser.query('ops', 'matching.rank', { projectId }),
      ]) {
        expect(response.data).toBeUndefined();
        expect(response.error?.data.reason).toBe('no_usable_rules');
        expect(response.error?.message).toContain('no usable rules');
        expect(response.raw).not.toContain('zzz private');
      }
      await expect(target.deps.seams.matching.rank({ projectId, limit: 5 })).rejects.toMatchObject({
        reason: 'no_usable_rules',
      });
      // Ops can still open the rules and fix them.
      const rules = await getRules(projectId);
      expect(rules.data).toMatchObject({ items: [], revision: expectedRevision, ignored });
      expect(rules.raw).not.toContain('zzz private');

      const save = (revision: number, rules: Requirement[]) =>
        saveRules({ db }, ops.id, { projectId, expectedRevision: revision, items: rules });
      await save(expectedRevision, [rule({ kind: 'min_weekly_hours', value: 5 })]);
      expect(await rowOf(projectId, person)).toBeDefined();
      await save(expectedRevision + 1, [skillRule('valuation')]);
      expect(await rowOf(projectId, person)).toBeDefined();
    },
  );

  it('can’t read saved rules that aren’t a list', () => {
    // The database refuses these too.
    for (const saved of [null, undefined, 'zzz private term', { note: 'zzz private term' }]) {
      expect(() => readSavedRules(saved)).toThrow(
        expect.objectContaining({ reason: 'unsupported_rule', cause: undefined }),
      );
    }
  });

  it.each([
    ['a credential we know', [rule({ kind: 'credential', tag: 'cfa' })]],
    ['a credential we don’t know', [rule({ kind: 'credential', tag: 'cisa' })]],
    ['years', [rule({ kind: 'min_years', value: 8 })]],
    ['a skill we don’t know', [skillRule('zzz private term')]],
    [
      'a domain we don’t know',
      [rule({ kind: 'domain', tag: 'zzz private term', importance: 'required' })],
    ],
    ['a kind we don’t know', [rule({ kind: 'zzz private term', tag: 'sql' })]],
    ['an extra property', [{ ...skillRule('sql'), note: 'zzz private term' }]],
    ['something missing', [rule({ kind: 'skill', tag: 'sql' })]],
    ['two minimums', [5, 6].map((value) => rule({ kind: 'min_weekly_hours', value }))],
  ] as [string, unknown[]][])(
    'ranks nobody and changes nothing if the saved rules have %s, even with a good rule',
    async (_why, bad) => {
      const projectId = await makeProject();
      await makeExpert(tags(['valuation']));
      const items = [skillRule('valuation'), ...bad];
      await db.insert(projectMatchRules).values({ projectId, items, updatedBy: ops.id });
      const before = await rulesRows(projectId);

      const lines: string[] = [];
      const app = createTestApp(db, {
        log: createLogger('api', { write: (line) => lines.push(line) }),
      });
      try {
        const session = new TestBrowser(app);
        for (const [name, cookie] of browser.cookies) session.cookies.set(name, cookie);
        const save = { projectId, expectedRevision: 1, items: [] };
        for (const response of [
          await session.query('ops', 'matching.list', {
            projectId,
            group: 'ranked',
            includePipeline: false,
            limit: 5,
          }),
          await session.query('ops', 'matching.rank', { projectId }),
          await session.query('ops', 'matching.getRules', { projectId }),
          await session.mutate('ops', 'matching.saveRules', save),
        ]) {
          expect(response.data).toBeUndefined();
          expect(response.error?.data.reason).toBe('unsupported_rule');
          expect(response.raw).not.toMatch(/zzz private|\bcisa\b|\bcfa\b/);
        }
        await expect(app.deps.seams.matching.rank({ projectId, limit: 5 })).rejects.toMatchObject({
          reason: 'unsupported_rule',
        });
      } finally {
        await app.app.close();
      }
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.join('')).not.toMatch(/zzz private|\bcisa\b|\bcfa\b/);
      expect(await rulesRows(projectId)).toEqual(before);
      expect(await eventRows(projectId)).toEqual([]);
    },
  );

  it.each([
    ['a credential', { kind: 'credential', tag: 'cfa' }],
    ['years', { kind: 'min_years', value: 8 }],
  ])('can’t save %s, and records nothing', async (_why, value) => {
    const projectId = await makeProject();
    const items = [skillRule('valuation'), rule(value)];
    const input = { projectId, expectedRevision: 0, items };
    const result = await browser.mutate('ops', 'matching.saveRules', input);
    expect(result.error?.data.reason).toBe('invalid_input');
    // Other server code can't save them either.
    expect(() => cleanRequirements(items)).toThrow();
    expect(await rulesRows(projectId)).toEqual([]);
    expect(await eventRows(projectId)).toEqual([]);
  });

  it('has no rule preview or credential review, and calling one changes nothing', async () => {
    const projectId = await makeProject();
    const person = await makeExpert();
    const saved = async () => ({
      rules: await rulesRows(projectId),
      reviews: await db.select().from(credentialReviews),
      events: await db.execute(sql`SELECT count(*)::int AS total FROM ${events}`),
    });
    const before = await saved();
    const review = { expertId: person, tag: 'cfa', factHash: 'a'.repeat(64), decision: 'accepted' };
    for (const response of [
      await browser.query('ops', 'matching.previewRules', { projectId, items: [] }),
      await browser.mutate('ops', 'matching.previewRules', { projectId, items: [] }),
      await browser.query('ops', 'matching.reviewCredential', review),
      await browser.mutate('ops', 'matching.reviewCredential', review),
    ]) {
      expect(response.status).toBe(404);
      expect(response.data).toBeUndefined();
    }
    const after = await saved();
    expect(after.rules).toEqual(before.rules);
    expect(after.reviews).toEqual([]);
    expect([...after.events]).toEqual([...before.events]);
  });

  it('keeps a merged rule required if either name was required', async () => {
    const projectId = await makeProject();
    const first = skillRule('financial modeling', 'preferred');
    await db.insert(projectMatchRules).values({
      projectId,
      items: [first, skillRule('financial modelling', 'required')],
      updatedBy: ops.id,
    });
    expect((await getRules(projectId)).data?.items).toEqual([
      { ...first, tag: 'financial modelling', importance: 'required' },
    ]);
  });

  it('accepts every reviewed spelling of a skill or field', () => {
    for (const { kind, label, aliases } of TERMS) {
      if (kind === 'credential') continue;
      for (const tag of [label, ...aliases]) {
        const item = rule({ kind, tag, importance: 'required' });
        expect(cleanRequirements([item]), `${kind} ${tag}`).toEqual([{ ...item, tag: label }]);
      }
    }
  });

  it('refuses line breaks, unknown and personal terms without recording them', async () => {
    const projectId = await makeProject();
    const lines: string[] = [];
    const app = createTestApp(db, {
      log: createLogger('api', { write: (line) => lines.push(line) }),
    });
    try {
      const session = new TestBrowser(app);
      for (const [name, cookie] of browser.cookies) session.cookies.set(name, cookie);
      for (const [kind, tag, reason] of [
        ['skill', 'financial\nmodelling', 'invalid_input'],
        ['skill', 'financial\fmodelling', 'invalid_input'],
        ['domain', 'mental\rhealth', 'invalid_input'],
        ['skill', 'unknown synthetic skill', 'unknown_term'],
        ['domain', 'my diagnosis is private', 'unknown_term'],
        ['skill', 'someone@example.test', 'unknown_term'],
      ] as const) {
        const items = [rule({ kind, tag, importance: 'required' })];
        expect(() => cleanRequirements(items)).toThrow(
          'A rule uses a term that isn’t on our list yet.',
        );
        const response = await session.mutate('ops', 'matching.saveRules', {
          projectId,
          items,
          expectedRevision: 0,
        });
        expect(response.error?.data.reason).toBe(reason);
        expect(JSON.stringify(response.error)).not.toContain(JSON.stringify(tag));
        expect(response.error?.message).not.toContain(tag);
        const logs = lines.join('');
        expect(logs).not.toContain(tag);
        expect(logs).not.toContain(JSON.stringify(tag).slice(1, -1));
        expect(logs).not.toContain(encodeURIComponent(tag));
      }
      expect(lines.length).toBeGreaterThan(0);
      expect(await eventRows(projectId)).toEqual([]);
      expect(await rulesRows(projectId)).toEqual([]);
    } finally {
      await app.app.close();
    }
  });

  it('saves the standard name, and refuses repeats and rules about who someone is', async () => {
    const projectId = await makeProject();
    const save = (items: Requirement[], expectedRevision = 0) =>
      browser.mutate('ops', 'matching.saveRules', { projectId, expectedRevision, items });

    const repeated = [skillRule('financial modeling'), skillRule('financial modelling')];
    expect((await save(repeated)).error?.data.reason).toBe('invalid_input');

    for (const tag of ['nigerian citizen', 'under 35 years old', 'kurdish', 'london-based']) {
      const result = await save([skillRule(tag)]);
      expect(result.error?.data.reason).toBe('unknown_term');
      // It says what to do next, but never repeats what was typed.
      expect(result.error?.message).toContain('ask the Aptura team to add it');
      expect(result.raw).not.toContain(tag);
    }
    expect((await save([skillRule('financial modeling')])).data).toEqual({ revision: 1 });
    expect((await rulesRows(projectId))[0]?.items).toMatchObject([{ tag: 'financial modelling' }]);
    expect((await save([], 0)).error?.data.reason).toBe('stale_revision');
  });

  it('limits how often one person can change one project', async () => {
    const [limited, other] = [await makeProject(), await makeProject()];
    const save = async (projectId: string) =>
      (
        await browser.mutate('ops', 'matching.saveRules', {
          projectId,
          expectedRevision: 99,
          items: [],
        })
      ).error?.data.reason;
    for (let attempt = 0; attempt < 30; attempt++) {
      expect(await save(limited)).toBe('stale_revision');
    }
    expect(await save(limited)).toBe('rate_limited');
    // The same ID in capitals is the same project.
    expect(await save(limited.toUpperCase())).toBe('rate_limited');
    expect(await save(other)).toBe('stale_revision');
  });

  it('lets one of two first saves through, and records only counts', async () => {
    const projectId = await makeProject();
    const save = (connection: Db) =>
      saveRules({ db: connection }, ops.id, {
        projectId,
        expectedRevision: 0,
        items: [skillRule('valuation')],
      }).catch((error: unknown) => error);
    const [first, second] = await lockRace(database, {
      first: save,
      second: save,
      waitsOn: /from "projects".*for no key update/i,
    });
    expect(first).toEqual({ revision: 1 });
    expect(second).toMatchObject({ reason: 'stale_revision' });

    const saved = await eventRows(projectId);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ type: 'match_rules.updated', expertId: null });
    expect(saved[0]?.payload).toEqual({ revision: 1, ruleCount: 1 });
    expect(JSON.stringify(saved)).not.toContain('valuation');
  });

  it('stops a deactivated ops user', async () => {
    const former = await insertUser(db, 'ops');
    await db.update(users).set({ status: 'deactivated' }).where(eq(users.id, former.id));
    const projectId = await makeProject();
    await expect(
      saveRules({ db }, former.id, { projectId, expectedRevision: 0, items: [] }),
    ).rejects.toMatchObject({ reason: 'wrong_role' });
    expect(await rulesRows(projectId)).toEqual([]);
  });
});

describe('the list of projects', () => {
  it('lists only open projects for ops, newest first, with nothing else about them', async () => {
    const open = { id: newId(), name: 'Open project', status: 'active' as const };
    const draft = { id: newId(), name: 'Draft project', status: 'draft' as const };
    const closed = (['paused', 'completed', 'archived'] as const).map((status) => ({
      id: newId(),
      name: `Not listed: ${status}`,
      status,
    }));
    for (const [index, project] of [draft, open, ...closed].entries()) {
      await db.insert(projects).values({
        ...project,
        clientName: 'PRIVATE CLIENT',
        description: 'PRIVATE DESCRIPTION',
        createdBy: ops.id,
        createdAt: new Date(Date.UTC(2099, 0, index + 1)),
      });
    }
    const result = await browser.query<{ projects: unknown[]; more: boolean }>(
      'ops',
      'matching.listProjects',
    );
    expect(result.data?.projects.slice(0, 2)).toEqual([open, draft]);
    expect(result.raw).not.toMatch(/PRIVATE|Not listed/);

    const expert = await insertAccount(db, 'expert');
    const other = new TestBrowser(target);
    expect((await other.query('ops', 'matching.listProjects')).error?.data.reason).toBe(
      'signed_out',
    );
    await other.signIn('expert', expert.email);
    expect((await other.query('expert', 'matching.listProjects')).error?.data.reason).toBe(
      'wrong_role',
    );
  });

  it('lists 50 and says if there are more', async () => {
    await db.insert(projects).values(
      Array.from({ length: 51 }, (_, n) => ({
        name: `Project ${n}`,
        status: 'active' as const,
        createdBy: ops.id,
      })),
    );
    const { data } = await browser.query<{ projects: unknown[]; more: boolean }>(
      'ops',
      'matching.listProjects',
    );
    expect(data?.projects).toHaveLength(50);
    expect(data?.more).toBe(true);
  });
});

describe('a large pool', () => {
  it('reads people in batches, with nobody missing or repeated', async () => {
    const projectId = await makeProject();
    const people = Array.from({ length: 1_101 }, () => newId());
    await db.insert(users).values(
      people.map((id) => ({
        id,
        role: 'expert' as const,
        email: `${id}@example.test`,
        passwordHash: 'not-a-real-hash',
        fullName: 'Pool Person',
      })),
    );
    const [job] = await db
      .insert(jobs)
      .values({ title: 'Pool', description: 'Pool.', createdBy: ops.id })
      .returning({ id: jobs.id });
    if (job === undefined) throw new Error('no job');
    await db.insert(applications).values(
      people.map((expertId) => ({
        expertId,
        jobId: job.id,
        status: 'ready' as const,
        submittedAt: new Date(),
      })),
    );

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page: MatchPage = await listMatches(target.deps, {
        projectId,
        group: 'ranked',
        includePipeline: false,
        limit: 50,
        cursor,
      });
      seen.push(...page.rows.map(({ expertId }) => expertId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined && seen.length < 150);
    expect(seen).toHaveLength(150);
    expect(new Set(seen).size).toBe(seen.length);

    const ids = await inSnapshot(db, async (tx) => {
      const all: string[] = [];
      for (let after: string | null = null; ;) {
        const batch: string[] = await loadCandidateIds(tx, { includePipeline: false }, after);
        all.push(...batch);
        const last = batch.at(-1);
        if (batch.length < 500 || last === undefined) return all;
        after = last;
      }
    });
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of people) expect(ids).toContain(id);
  }, 60_000);
});
