import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentResultBaselines,
  assessments,
  assessmentVersions,
  events,
  expertProfiles,
  expertStepResults,
  jobs,
  jobSteps,
  newId,
  outboxMessages,
  profileFields,
  projectAssignments,
  projects,
  rateLimits,
  talentProfiles,
  users,
  type Db,
  type PoolStatus,
} from '@aptura/db';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createLogger } from '../../core/logger.js';
import { coreTags, UNKNOWN_SOURCE } from '../../talent/shared.js';
import type { FactSource, SourcedTag } from '../../talent/types.js';
import { createTestApp, insertAccount, TestBrowser } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { decryptCursor, encryptCursor } from './cursor.js';
import type { SearchInput, SearchPage } from './query.js';
import { runSearch } from './service.js';

/*
 * Pool search: the whole pool, by shared skills and fields, past scores and
 * past projects. Nothing private may change a response, order, page or cursor.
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

beforeEach(async () => {
  // Each test has its own pool. Everyone from earlier tests is out of it.
  await db.update(users).set({ status: 'deactivated' }).where(eq(users.role, 'expert'));
  await db.delete(rateLimits);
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

const NONE: SearchInput = {
  skills: { terms: [], match: 'any' },
  domains: { terms: [], match: 'any' },
  score: null,
  projects: { ids: [], match: 'any' },
  includeBlocked: false,
  limit: 25,
};
const skills = (terms: string[], match: 'any' | 'all' = 'any'): Partial<SearchInput> => ({
  skills: { terms, match },
});

const post = (input: Partial<SearchInput> & { cursor?: string } = {}) =>
  browser.mutate<SearchPage>('ops', 'search.run', { ...NONE, ...input });
async function search(input: Partial<SearchInput> & { cursor?: string } = {}) {
  const { data, raw } = await post(input);
  if (data === undefined) throw new Error(raw);
  return data;
}
const idsOf = (page: SearchPage) => page.rows.map(({ expertId }) => expertId);

async function saveTags(
  expertId: string,
  field: 'skills' | 'domains',
  value: SourcedTag[],
  column = coreTags(value),
) {
  await db
    .insert(profileFields)
    .values({ expertId, field, value, protected: true })
    .onConflictDoUpdate({ target: [profileFields.expertId, profileFields.field], set: { value } });
  await db
    .update(expertProfiles)
    .set({ [field]: column })
    .where(eq(expertProfiles.userId, expertId));
}

async function makeExpert(
  skillTags: SourcedTag[] = [],
  domainTags: SourcedTag[] = [],
  poolStatus: PoolStatus = 'active',
) {
  const { id } = await insertUser(db, 'expert');
  await db.insert(talentProfiles).values({ expertId: id, revision: 1 });
  await saveTags(id, 'skills', skillTags);
  await saveTags(id, 'domains', domainTags);
  await db.update(expertProfiles).set({ poolStatus }).where(eq(expertProfiles.userId, id));
  return id;
}

async function makeProject(name = 'Past project') {
  const id = newId();
  await db.insert(projects).values({ id, name, status: 'active', createdBy: ops.id });
  return id;
}

async function makeAssessment(title = 'Modelling test') {
  const [assessmentId, versionId] = [newId(), newId()];
  await db.insert(assessments).values({
    id: assessmentId,
    kind: 'quiz',
    title,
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
  return { assessmentId, versionId };
}

/** A saved result, with the original record it was copied from. */
async function saveResult(
  expertId: string,
  assessmentId: string,
  score: number | null,
  {
    status = 'passed',
    kind = 'assessment',
    decidedAt = new Date('2026-06-01T00:00:00Z'),
    expiresAt = null,
  }: {
    status?: 'passed' | 'failed';
    kind?: 'assessment' | 'project_test';
    decidedAt?: Date;
    expiresAt?: Date | null;
  } = {},
) {
  const result = { expertId, assessmentId, kind, status, score, decidedAt, expiresAt };
  const sourceBaselineId = newId();
  await db
    .insert(assessmentResultBaselines)
    .values({ ...result, id: sourceBaselineId, updatedAt: decidedAt });
  await db.insert(expertStepResults).values({ ...result, sourceBaselineId });
}

it('lists everyone in the pool, newest first, with clear pool statuses and no private details', async () => {
  const active = await makeExpert(tags(['sql']));
  const paused = await makeExpert([], [], 'paused');
  const blocked = await makeExpert([], [], 'blocked');
  const gone = await makeExpert();
  await db.update(users).set({ status: 'deactivated' }).where(eq(users.id, gone));
  const suspended = await makeExpert();
  await db.update(users).set({ status: 'suspended' }).where(eq(users.id, suspended));
  const erased = await makeExpert(tags(['sql']));
  await db.update(users).set({ anonymizedAt: new Date() }).where(eq(users.id, erased));

  const row = (expertId: string, poolStatus: PoolStatus) => ({
    expertId,
    name: 'Test Person',
    poolStatus,
    reasons: [],
  });
  expect(await search()).toEqual({
    rows: [row(paused, 'paused'), row(active, 'active')],
    nextCursor: null,
    partial: false,
  });
  expect((await search({ includeBlocked: true })).rows).toEqual([
    row(blocked, 'blocked'),
    row(paused, 'paused'),
    row(active, 'active'),
  ]);
  expect(idsOf(await search({ includeBlocked: true, ...skills(['sql']) }))).toEqual([active]);
});

it('finds exact and more specific terms, any or all, but never related or broader ones', async () => {
  const both = await makeExpert(tags(['python', 'sql']), tags(['banking']));
  const one = await makeExpert(tags(['python']));
  const broad = await makeExpert([], tags(['finance']));
  expect(idsOf(await search(skills(['sql', 'python'])))).toEqual([one, both]);
  expect(idsOf(await search(skills(['sql', 'python'], 'all')))).toEqual([both]);
  expect(idsOf(await search({ domains: { terms: ['finance'], match: 'all' } }))).toEqual([
    broad,
    both,
  ]);
  // Banking is a kind of finance, but finance isn't a kind of banking.
  expect(idsOf(await search({ domains: { terms: ['banking'], match: 'any' } }))).toEqual([both]);
  // Every kind of filter must match.
  const page = await search({
    ...skills(['sql']),
    domains: { terms: ['finance'], match: 'any' },
  });
  expect(page.rows).toEqual([
    {
      expertId: both,
      name: 'Test Person',
      poolStatus: 'active',
      reasons: [
        {
          filter: 'skill',
          label: 'SQL',
          detail: 'Added by the expert, not checked by Aptura',
        },
        {
          filter: 'field',
          label: 'Finance',
          detail: 'Banking is more specific. Added by the expert, not checked by Aptura',
        },
      ],
    },
  ]);
  // Python matched nothing that was searched for, so it isn't shown.
  expect(JSON.stringify(page)).not.toMatch(/python/i);
});

it.each<[string, SourcedTag[], string[] | undefined]>([
  ['from a CV', tags(['sql'], fromCv), undefined],
  ['from a CV, marked as confirmed', tags(['sql'], { ...fromCv, checkedAt: AT }), undefined],
  ['dismissed', tags(['sql'], { ...fromCv, removedAt: AT }), undefined],
  ['removed', tags(['sql'], { ...entered, removedAt: AT }), undefined],
  ['of unknown origin', tags(['sql'], UNKNOWN_SOURCE), undefined],
  ['not in the core profile', tags(['sql']), []],
  ['only in the core profile', [], ['sql']],
])(
  'gives the same pages, order and cursor position with a skill that’s %s',
  async (_why, hidden, column) => {
    const people = [await makeExpert(), await makeExpert(), await makeExpert()].reverse();
    const person = people[1];
    if (person === undefined) throw new Error('no expert');
    const everything = async () => {
      const pages: unknown[] = [];
      for (const input of [{}, skills(['sql']), skills(['sql', 'python'], 'all')]) {
        let cursor: string | undefined;
        do {
          const page = await search({
            ...input,
            limit: 1,
            ...(cursor === undefined ? {} : { cursor }),
          });
          cursor = page.nextCursor ?? undefined;
          pages.push({
            ...page,
            nextCursor:
              cursor === undefined
                ? null
                : decryptCursor(target.deps.env, cursor, { ...NONE, ...input, limit: 1 }, ops.id)
                    .after,
          });
        } while (cursor !== undefined);
      }
      return pages;
    };
    const before = await everything();
    expect(before).toHaveLength(5);
    await saveTags(person, 'skills', hidden, column);
    const after = await everything();
    expect(after).toEqual(before);
    expect(JSON.stringify(after)).not.toContain(QUOTE);
  },
);

it.each(['skills', 'domains'] as const)(
  'keeps private %s out, even next to a shared one',
  async (field) => {
    const [sharedTerm, hiddenTerm] =
      field === 'skills' ? (['sql', 'python'] as const) : (['finance', 'insurance'] as const);
    const person = await makeExpert();
    await saveTags(person, field, tags([sharedTerm]));
    const run = async () => [
      await search({ [field]: { terms: [sharedTerm], match: 'all' } }),
      await search({ [field]: { terms: [sharedTerm, hiddenTerm], match: 'any' } }),
      await search({ [field]: { terms: [sharedTerm, hiddenTerm], match: 'all' } }),
      await search({ [field]: { terms: [hiddenTerm], match: 'any' } }),
    ];
    const before = await run();
    expect(before.map(idsOf)).toEqual([[person], [person], [], []]);
    // Each one is hidden for only one reason, so another rule can't hide it instead.
    for (const source of [fromCv, { ...entered, removedAt: AT }]) {
      await saveTags(person, field, [...tags([sharedTerm]), ...tags([hiddenTerm], source)]);
      expect(await run()).toEqual(before);
    }
  },
);

it('only counts a current pass at or above the minimum, and says which test it was', async () => {
  const { assessmentId } = await makeAssessment();
  const { assessmentId: otherTest } = await makeAssessment('Other test');
  const past = new Date('2026-07-01T00:00:00Z');
  const [pass, low, noScore, failed, expired, elsewhere] = [
    await makeExpert(),
    await makeExpert(),
    await makeExpert(),
    await makeExpert(),
    await makeExpert(),
    await makeExpert(),
  ];
  await makeExpert();
  await saveResult(pass, assessmentId, 80);
  await saveResult(low, assessmentId, 79.99);
  await saveResult(noScore, assessmentId, null);
  await saveResult(failed, assessmentId, 95, { status: 'failed' });
  await saveResult(expired, assessmentId, 95, { expiresAt: past });
  await saveResult(elsewhere, otherTest, 90);

  expect((await search({ score: { assessmentId, minimum: 80 } })).rows).toEqual([
    expect.objectContaining({
      expertId: pass,
      reasons: [{ filter: 'score', label: 'Modelling test', detail: '80 out of 100, passed' }],
    }),
  ]);
  expect(idsOf(await search({ score: { assessmentId: null, minimum: 80 } }))).toEqual([
    elsewhere,
    pass,
  ]);
  // Even a minimum of 0 needs a score.
  expect(idsOf(await search({ score: { assessmentId, minimum: 0 } }))).toEqual([low, pass]);
});

/** A real graded attempt that hasn't been copied into the saved results. */
async function addAttempt(
  expertId: string,
  { assessmentId, versionId }: Awaited<ReturnType<typeof makeAssessment>>,
  kind: 'assessment' | 'project_test',
  result: { passed: boolean; finalScore: number; decidedAt: Date },
  attemptNumber = 1,
) {
  const id = newId();
  const projectId = await makeProject();
  const [jobId, jobStepId, applicationId, applicationStepId] = [newId(), newId(), newId(), newId()];
  await db.insert(jobs).values({
    id: jobId,
    projectId,
    title: 'Reviewer',
    description: 'Review models.',
    createdBy: ops.id,
  });
  await db.insert(jobSteps).values({ id: jobStepId, jobId, position: 1, kind, assessmentId });
  await db.insert(applications).values({ id: applicationId, expertId, jobId });
  await db
    .insert(applicationSteps)
    .values({ id: applicationStepId, applicationId, jobId, jobStepId });
  const { passed, finalScore, decidedAt } = result;
  await db.insert(assessmentAttempts).values({
    id,
    expertId,
    assessmentId,
    assessmentVersionId: versionId,
    projectId,
    applicationId,
    applicationStepId,
    attemptNumber,
    status: 'graded',
    startedAt: decidedAt,
    submittedAt: decidedAt,
    gradedAt: decidedAt,
    passed,
    finalScore,
  });
  return id;
}

it('drops a saved pass after a newer attempt of the same kind, or a regrade', async () => {
  const test = await makeAssessment();
  const { assessmentId } = test;
  const [retaken, regraded] = [await makeExpert(), await makeExpert()];
  const decidedAt = new Date('2026-06-01T00:00:00Z');
  const result = { passed: true, finalScore: 90, decidedAt };
  const attempts = new Map<string, string>();
  for (const expertId of [retaken, regraded]) {
    const sourceAttemptId = await addAttempt(expertId, test, 'assessment', result);
    attempts.set(expertId, sourceAttemptId);
    await db.insert(expertStepResults).values({
      expertId,
      assessmentId,
      kind: 'assessment',
      status: 'passed',
      score: 90,
      decidedAt,
      sourceAttemptId,
    });
  }
  const filter = { score: { assessmentId, minimum: 80 } };
  expect(idsOf(await search(filter))).toEqual([regraded, retaken]);

  const later = { passed: true, finalScore: 60, decidedAt: new Date('2026-08-01T00:00:00Z') };
  await addAttempt(retaken, test, 'assessment', later, 2);
  expect(idsOf(await search(filter))).toEqual([regraded]);

  await db
    .update(assessmentAttempts)
    .set({ finalScore: 75 })
    .where(eq(assessmentAttempts.id, attempts.get(regraded) ?? ''));
  expect(idsOf(await search(filter))).toEqual([]);
});

it.each([
  ['assessment', 'project_test', false],
  ['project_test', 'assessment', true],
] as const)(
  'uses the project test on an exact tie: saved %s pass, unsaved %s fail',
  async (savedKind, otherKind, matches) => {
    const test = await makeAssessment();
    const person = await makeExpert();
    const decidedAt = new Date('2026-06-01T00:00:00Z');
    await saveResult(person, test.assessmentId, 90, { kind: savedKind, decidedAt });
    await addAttempt(person, test, otherKind, { passed: false, finalScore: 20, decidedAt });
    const page = await search({ score: { assessmentId: test.assessmentId, minimum: 80 } });
    expect(idsOf(page)).toEqual(matches ? [person] : []);
  },
);

const kinds = ['assessment', 'project_test'] as const;
it.each([
  ...kinds.map((kind) => [`an unsaved ${kind} fail`, kind, false, 20, false] as const),
  ...kinds.map((kind) => [`an unsaved, lower ${kind} pass`, kind, true, 60, false] as const),
  ['a saved project_test fail', 'project_test', false, 20, true] as const,
])('lets a newer result beat an older pass: %s', async (_why, kind, passed, score, isSaved) => {
  const test = await makeAssessment();
  const { assessmentId } = test;
  const { assessmentId: otherTest } = await makeAssessment('Other test');
  const [person, control] = [await makeExpert(), await makeExpert()];
  for (const id of [person, control]) await saveResult(id, assessmentId, 90);
  const filters = [assessmentId, null].map((id) => ({
    score: { assessmentId: id, minimum: 50 },
  }));
  for (const filter of filters) expect(idsOf(await search(filter))).toEqual([control, person]);

  // An older decision, in either step kind, doesn't change anything.
  const older = new Date('2026-05-01T00:00:00Z');
  await addAttempt(control, test, kind, { passed: false, finalScore: 10, decidedAt: older });
  for (const filter of filters) expect(idsOf(await search(filter))).toEqual([control, person]);

  const decidedAt = new Date('2026-08-01T00:00:00Z');
  if (isSaved) {
    await saveResult(person, assessmentId, score, { status: 'failed', kind, decidedAt });
  } else {
    await addAttempt(person, test, kind, { passed, finalScore: score, decidedAt });
  }
  // Even if the newer pass is high enough, it can't count until it's saved.
  for (const filter of filters) expect(idsOf(await search(filter))).toEqual([control]);

  // A pass in a different test still counts towards "any test", and only that one is shown.
  await saveResult(person, otherTest, 60);
  expect(idsOf(await search({ score: { assessmentId, minimum: 50 } }))).toEqual([control]);
  const any = await search({ score: { assessmentId: null, minimum: 50 } });
  expect(any.rows.find(({ expertId }) => expertId === person)?.reasons).toEqual([
    { filter: 'score', label: 'Other test', detail: '60 out of 100, passed' },
  ]);
});

it('searches past projects, any or all, and never uses or shows a private reason for leaving', async () => {
  const [first, second] = [await makeProject('First project'), await makeProject('Second project')];
  const [both, current, performance] = [await makeExpert(), await makeExpert(), await makeExpert()];
  const ended = { assignedBy: ops.id, assignedAt: new Date(0), endedAt: new Date(1000) };
  await db.insert(projectAssignments).values([
    { ...ended, projectId: first, expertId: both, status: 'completed' },
    {
      ...ended,
      projectId: second,
      expertId: both,
      status: 'removed',
      removalReason: 'project_ended',
      removalNote: 'PRIVATE NOTE',
    },
    { projectId: first, expertId: current, assignedBy: ops.id },
    {
      ...ended,
      projectId: first,
      expertId: performance,
      status: 'removed',
      removalReason: 'performance',
    },
  ]);
  for (const removalReason of ['availability', 'expert_request', 'integrity', 'other'] as const) {
    await db.insert(projectAssignments).values({
      ...ended,
      projectId: first,
      expertId: await makeExpert(),
      status: 'removed',
      removalReason,
    });
  }
  const any = await search({ projects: { ids: [first, second], match: 'any' } });
  expect(any.rows.map(({ expertId, reasons }) => [expertId, reasons])).toEqual([
    [
      performance,
      [
        {
          filter: 'project',
          label: 'First project',
          detail: 'Assignment ended for performance',
        },
      ],
    ],
    [current, [{ filter: 'project', label: 'First project', detail: 'Working on it now' }]],
    [
      both,
      [
        { filter: 'project', label: 'First project', detail: 'Completed' },
        { filter: 'project', label: 'Second project', detail: 'The project ended' },
      ],
    ],
  ]);
  expect(idsOf(await search({ projects: { ids: [first, second], match: 'all' } }))).toEqual([both]);
  expect(JSON.stringify(any)).not.toMatch(/PRIVATE|availability|integrity/);
});

it('never reads a private reason for leaving', async () => {
  const projectId = await makeProject();
  for (const removalReason of ['performance', 'integrity'] as const) {
    await db.insert(projectAssignments).values({
      projectId,
      expertId: await makeExpert(),
      assignedBy: ops.id,
      assignedAt: new Date(0),
      endedAt: new Date(1000),
      status: 'removed',
      removalReason,
    });
  }
  // Drizzle uses this to decode every reason it reads that isn't null.
  const read = vi.spyOn(projectAssignments.removalReason, 'mapFromDriverValue');
  try {
    const page = await search({ projects: { ids: [projectId], match: 'all' } });
    expect(page.rows).toHaveLength(1);
    expect(read.mock.calls.map(([value]) => value)).toEqual(['performance']);
  } finally {
    read.mockRestore();
  }
});

it('shows the newest outcome on one project, and skips a newer private one', async () => {
  const projectId = await makeProject('Repeat project');
  const expertId = await makeExpert();
  const work = (day: number) => ({
    projectId,
    expertId,
    assignedBy: ops.id,
    assignedAt: new Date(Date.UTC(2026, 0, day)),
    endedAt: new Date(Date.UTC(2026, 0, day, 12)),
  });
  // They're added out of order, so their IDs don't give the answer.
  await db
    .insert(projectAssignments)
    .values({ ...work(2), id: newId(), status: 'removed', removalReason: 'performance' });
  await db.insert(projectAssignments).values({ ...work(1), id: newId(), status: 'completed' });
  await db
    .insert(projectAssignments)
    .values({ ...work(3), id: newId(), status: 'removed', removalReason: 'integrity' });
  const page = await search({ projects: { ids: [projectId], match: 'all' } });
  expect(page.rows[0]?.reasons).toEqual([
    { filter: 'project', label: 'Repeat project', detail: 'Assignment ended for performance' },
  ]);
});

it('pages through everyone once, and uses a changed skill from then on', async () => {
  const people: string[] = [];
  for (let i = 0; i < 5; i++) people.unshift(await makeExpert(tags(['sql'])));
  const first = await search({ ...skills(['sql']), limit: 2 });
  expect(idsOf(first)).toEqual(people.slice(0, 2));
  const cursor = first.nextCursor ?? '';
  const changed = people[2] ?? '';
  await saveTags(changed, 'skills', []);
  // Someone new goes before page 1, so this search won't reach them.
  await makeExpert(tags(['sql']));
  const second = await search({ ...skills(['sql']), limit: 2, cursor });
  expect(idsOf(second)).toEqual(people.slice(3));
  expect(second).toMatchObject({ nextCursor: null, partial: false });

  // An exactly full last page doesn't offer an empty one after it.
  const exact = await search({ ...skills(['sql']), limit: 5 });
  expect(exact.rows).toHaveLength(5);
  expect(exact.nextCursor).toBeNull();
});

it('stops after a fixed number of people, says so, and can keep searching', async () => {
  const match = await makeExpert(tags(['sql']));
  const newer = Array.from({ length: 1_001 }, () => newId());
  await db.insert(users).values(
    newer.map((id) => ({
      id,
      role: 'expert' as const,
      email: `${id}@example.test`,
      passwordHash: 'not-a-real-hash',
      fullName: 'Pool Person',
    })),
  );
  const input: SearchInput = { ...NONE, ...skills(['sql']) };
  const run = (cursor?: string) =>
    runSearch(
      target.deps,
      ops.id,
      { ...input, ...(cursor === undefined ? {} : { cursor }) },
      { batches: 2 },
    );
  const first = await run();
  expect(first).toMatchObject({ rows: [], partial: true });
  expect(first.nextCursor).not.toBeNull();
  const second = await run(first.nextCursor ?? '');
  expect(idsOf(second)).toEqual([match]);
  expect(second).toMatchObject({ partial: false, nextCursor: null });

  // One page can read several groups of 500. The next page starts after the last person shown.
  const newest = await makeExpert(tags(['sql']));
  const page = await search({ ...skills(['sql']), limit: 1 });
  expect(idsOf(page)).toEqual([newest]);
  expect(page.partial).toBe(false);
  const last = await search({ ...skills(['sql']), limit: 1, cursor: page.nextCursor ?? '' });
  expect(last).toMatchObject({ partial: false, nextCursor: null });
  expect(idsOf(last)).toEqual([match]);
}, 60_000);

it('keeps the cursor private, and refuses it if anything is different', async () => {
  for (let i = 0; i < 3; i++) await makeExpert(tags(['sql']));
  const input = { ...skills(['sql']), limit: 1 };
  const page = await search(input);
  const cursor = page.nextCursor ?? '';
  const after = page.rows[0]?.expertId ?? 'missing';
  const opened = [cursor, Buffer.from(cursor, 'base64url').toString('latin1')].join('\n');
  expect(opened).not.toContain(after);
  expect(opened).not.toMatch(/sql|filter|after/);
  // The same search never gives the same cursor, so two can't be compared.
  expect((await search(input)).nextCursor).not.toBe(cursor);
  // That isn't only because the time is different.
  const bound = { ...NONE, ...input };
  const make = () => encryptCursor(target.deps.env, { after, issuedAt: AT }, bound, ops.id);
  const [one, two] = [make(), make()].map((value) => Buffer.from(value, 'base64url'));
  expect(one?.subarray(0, 12)).not.toEqual(two?.subarray(0, 12));

  const refused = async (change: Partial<SearchInput> & { cursor?: string }) =>
    (await post({ ...input, cursor, ...change })).error?.data.reason;
  const flipped = Buffer.from(cursor, 'base64url');
  flipped[flipped.length - 1] = (flipped.at(-1) ?? 0) ^ 1;
  for (const [name, change] of [
    ['changed', { cursor: flipped.toString('base64url') }],
    ['cut short', { cursor: cursor.slice(0, 20) }],
    ['not a cursor', { cursor: 'abc' }],
    ['other terms', skills(['python'])],
    ['any or all', skills(['sql'], 'all')],
    ['a field', { domains: { terms: ['finance'], match: 'any' as const } }],
    ['any or all fields', { domains: { terms: [], match: 'all' as const } }],
    ['any or all projects', { projects: { ids: [], match: 'all' as const } }],
    ['blocked people', { includeBlocked: true }],
    ['page size', { limit: 2 }],
    ['a score', { score: { assessmentId: null, minimum: 1 } }],
    ['a project', { projects: { ids: [newId()], match: 'any' as const } }],
  ] satisfies [string, Partial<SearchInput> & { cursor?: string }][]) {
    expect(await refused(change), name).toBe('invalid_input');
  }
  expect((await post({ ...input, cursor })).status).toBe(200);

  // The exact test and minimum are checked too, not just that there's a score filter.
  const [{ assessmentId }, { assessmentId: otherTest }] = [
    await makeAssessment(),
    await makeAssessment(),
  ];
  const score = { assessmentId, minimum: 80 };
  const scored = encryptCursor(
    target.deps.env,
    { after, issuedAt: new Date().toISOString() },
    { ...NONE, ...input, score },
    ops.id,
  );
  expect(await refused({ cursor: scored, score: { ...score, minimum: 81 } })).toBe('invalid_input');
  expect(await refused({ cursor: scored, score: { ...score, assessmentId: otherTest } })).toBe(
    'invalid_input',
  );

  const full = { ...NONE, ...input };
  const otherOps = await insertAccount(db, 'ops');
  const other = new TestBrowser(target);
  await other.signIn('ops', otherOps.email);
  expect((await other.mutate('ops', 'search.run', { ...full, cursor })).error?.data.reason).toBe(
    'invalid_input',
  );
  for (const minutes of [-31, 5]) {
    const issuedAt = new Date(Date.now() + minutes * 60_000).toISOString();
    const stale = encryptCursor(target.deps.env, { after, issuedAt }, full, ops.id);
    expect(await refused({ cursor: stale })).toBe('results_changed');
  }
});

it('refuses bad filters and other people, and logs, saves or sends nothing', async () => {
  const lines: string[] = [];
  const app = createTestApp(db, {
    log: createLogger('api', { write: (line) => lines.push(line) }),
  });
  try {
    const session = new TestBrowser(app);
    for (const [name, cookie] of browser.cookies) session.cookies.set(name, cookie);
    const counts = async () => [
      ...(await db.execute(sql`SELECT (SELECT count(*)::int FROM ${events}) AS events,
        (SELECT count(*)::int FROM ${outboxMessages}) AS jobs`)),
    ];
    const before = await counts();
    const secret = 'zzz private belief';
    const ids = (count: number) => Array.from({ length: count }, () => newId());
    const id = newId();
    for (const [name, input, reason] of [
      ['an unknown term', skills([secret]), 'unknown_term'],
      ['an old name for a term', skills(['financial modeling']), 'unknown_term'],
      ['a credential', skills(['cfa']), 'unknown_term'],
      ['a skill as a field', { domains: { terms: ['sql'], match: 'any' } }, 'unknown_term'],
      ['a repeat', skills(['sql', 'sql']), 'invalid_input'],
      [
        'a repeated project',
        { projects: { ids: [id, id.toUpperCase()], match: 'any' } },
        'invalid_input',
      ],
      [
        '21 filters',
        { ...skills(['sql']), projects: { ids: ids(20), match: 'any' } },
        'invalid_input',
      ],
      ['a score above 100', { score: { assessmentId: null, minimum: 101 } }, 'invalid_input'],
      ['51 people', { limit: 51 }, 'invalid_input'],
      ['something extra', { name: secret }, 'invalid_input'],
    ] as const) {
      const result = await session.mutate('ops', 'search.run', { ...NONE, ...input });
      expect(result.error?.data.reason, name).toBe(reason);
      expect(result.raw).not.toContain(secret);
    }
    expect(
      (await session.mutate('ops', 'search.run', { ...NONE, ...skills(['sql']) })).status,
    ).toBe(200);
    // It can't be sent as a GET, so filters never go in a URL.
    expect((await session.query('ops', 'search.run', NONE)).status).toBe(405);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('')).not.toMatch(/zzz|private belief|"sql"|financial modeling/);
    expect(await counts()).toEqual(before);

    const expert = await insertAccount(db, 'expert');
    const other = new TestBrowser(app);
    expect((await other.mutate('ops', 'search.run', NONE)).error?.data.reason).toBe('signed_out');
    await other.signIn('expert', expert.email);
    expect((await other.mutate('expert', 'search.run', NONE)).error?.data.reason).toBe(
      'wrong_role',
    );
    expect((await other.query('expert', 'search.options')).error?.data.reason).toBe('wrong_role');
    // Signing in saves its own events, so compare from after it.
    const signedIn = await counts();
    expect((await other.mutate('expert', 'search.run', NONE)).error?.data.reason).toBe(
      'wrong_role',
    );
    expect((await session.query('ops', 'search.options')).status).toBe(200);
    expect(await counts()).toEqual(signedIn);
  } finally {
    await app.app.close();
  }
});

it('stops if the request runs out of time', async () => {
  await makeExpert();
  const stop = new AbortController();
  stop.abort();
  await expect(
    runSearch({ ...target.deps, deadline: stop.signal }, ops.id, NONE),
  ).rejects.toMatchObject({ reason: 'request_timeout' });
});

/** Counts a search's queries, and keeps its transaction settings. */
function watch(onQuery: (count: number) => void = () => undefined) {
  const seen = { queries: 0, settings: undefined as unknown };
  const transaction: Db['transaction'] = (run, settings) => {
    seen.settings = settings;
    return db.transaction(
      (tx) =>
        run(
          new Proxy(tx, {
            get(target, key) {
              const value: unknown = Reflect.get(target, key);
              if (typeof value !== 'function') return value;
              return (...args: unknown[]): unknown => {
                if (key === 'select' || key === 'execute') onQuery(++seen.queries);
                return Reflect.apply(value, target, args);
              };
            },
          }),
        ),
      settings,
    );
  };
  const watched = new Proxy(db, {
    get: (target, key): unknown => (key === 'transaction' ? transaction : Reflect.get(target, key)),
  });
  return { seen, deps: { ...target.deps, db: watched } };
}

it('reads one unchanging, read-only view, and gives an exact time', async () => {
  for (let i = 0; i < 2; i++) await makeExpert();
  const { seen, deps } = watch();
  const input = { ...NONE, limit: 1 };
  const page = await runSearch(deps, ops.id, input);
  expect(seen.settings).toEqual({ isolationLevel: 'repeatable read', accessMode: 'read only' });
  // Whole milliseconds could disagree with ranking about a result that has just expired.
  const { issuedAt } = decryptCursor(target.deps.env, page.nextCursor ?? '', input, ops.id);
  expect(issuedAt).toMatch(/\.\d{6}Z$/);
});

it('only checks enough scores to fill the page', async () => {
  const { assessmentId } = await makeAssessment();
  const people: string[] = [];
  for (let i = 0; i < 12; i++) {
    const id = await makeExpert();
    people.unshift(id);
    await saveResult(id, assessmentId, 90);
  }
  const { seen, deps } = watch();
  const input = { ...NONE, score: { assessmentId, minimum: 80 }, limit: 2 };
  const page = await runSearch(deps, ops.id, input);
  expect(idsOf(page)).toEqual(people.slice(0, 2));
  // The time, people and saved results, then two queries for each of three people.
  expect(seen.queries).toBe(9);
});

it('stops before its next query once there’s no time left', async () => {
  const person = await makeExpert(tags(['sql']), tags(['finance']));
  const projectId = await makeProject();
  await db.insert(projectAssignments).values({ projectId, expertId: person, assignedBy: ops.id });
  const { assessmentId } = await makeAssessment();
  await saveResult(person, assessmentId, 90);
  const input: SearchInput = {
    ...NONE,
    ...skills(['sql']),
    domains: { terms: ['finance'], match: 'any' },
    projects: { ids: [projectId], match: 'any' },
    score: { assessmentId, minimum: 80 },
  };
  expect(idsOf(await search(input))).toEqual([person]);
  // The time, people, skills, fields, past projects, then saved results.
  for (const last of [2, 3, 4, 5, 6]) {
    const stop = new AbortController();
    const { seen, deps } = watch((count) => {
      if (count === last) stop.abort();
    });
    await expect(
      runSearch({ ...deps, deadline: stop.signal }, ops.id, input),
    ).rejects.toMatchObject({ reason: 'request_timeout' });
    expect(seen.queries).toBe(last);
  }
});

it('checks 5,000 people, and isn’t partial if there’s nobody after them', async () => {
  const oldest = await makeExpert(tags(['sql']));
  const addPeople = (count: number) =>
    db.insert(users).values(
      Array.from({ length: count }, () => newId()).map((id) => ({
        id,
        role: 'expert' as const,
        email: `${id}@example.test`,
        passwordHash: 'not-a-real-hash',
        fullName: 'Pool Person',
      })),
    );
  for (const count of [2_500, 2_499]) await addPeople(count);
  const exact = await search(skills(['sql']));
  expect(idsOf(exact)).toEqual([oldest]);
  expect(exact).toMatchObject({ nextCursor: null, partial: false });

  await addPeople(1);
  const stopped = await search(skills(['sql']));
  expect(stopped).toMatchObject({ rows: [], partial: true });
  const rest = await search({ ...skills(['sql']), cursor: stopped.nextCursor ?? '' });
  expect(idsOf(rest)).toEqual([oldest]);
  expect(rest.nextCursor).toBeNull();
}, 60_000);

it('uses a newer result from the other step kind, even if it expired or is in the future', async () => {
  const test = await makeAssessment();
  const { assessmentId } = test;
  const [expired, future, control] = [await makeExpert(), await makeExpert(), await makeExpert()];
  for (const id of [expired, future, control]) await saveResult(id, assessmentId, 90);
  const filter = { score: { assessmentId, minimum: 80 } };
  expect(idsOf(await search(filter))).toEqual([control, future, expired]);
  await saveResult(expired, assessmentId, 95, {
    kind: 'project_test',
    decidedAt: new Date('2026-07-01T00:00:00Z'),
    expiresAt: new Date('2026-08-01T00:00:00Z'),
  });
  // A wrong clock must never let an older pass beat a later fail.
  await addAttempt(future, test, 'project_test', {
    passed: false,
    finalScore: 20,
    decidedAt: new Date('2099-01-01T00:00:00Z'),
  });
  expect(idsOf(await search(filter))).toEqual([control]);
});

it('checks the time before it checks each score', async () => {
  const { assessmentId } = await makeAssessment();
  const person = await makeExpert();
  await saveResult(person, assessmentId, 90);
  const input = { ...NONE, score: { assessmentId, minimum: 80 } };
  await saveResult(await makeExpert(), assessmentId, 90);
  // The time, people, saved results, then two for the first score.
  const stop = new AbortController();
  const { seen, deps } = watch((count) => {
    if (count === 5) stop.abort();
  });
  await expect(runSearch({ ...deps, deadline: stop.signal }, ops.id, input)).rejects.toMatchObject({
    reason: 'request_timeout',
  });
  expect(seen.queries).toBe(5);
});

it('limits the saved passes it checks, and continues after the last person it finished', async () => {
  const tests = [await makeAssessment(), await makeAssessment(), await makeAssessment()];
  const [first] = tests;
  if (first === undefined) throw new Error('no test');
  const oldest = await makeExpert();
  await saveResult(oldest, first.assessmentId, 90);
  const many = await makeExpert();
  for (const { assessmentId } of tests) await saveResult(many, assessmentId, 90);
  // These older passes don't count, but each still has to be checked.
  for (let i = 0; i < 3; i++) {
    const id = await makeExpert();
    await saveResult(id, first.assessmentId, 90);
    await addAttempt(id, first, 'project_test', {
      passed: false,
      finalScore: 20,
      decidedAt: new Date('2026-08-01T00:00:00Z'),
    });
  }
  const input: SearchInput = { ...NONE, score: { assessmentId: null, minimum: 80 } };
  const pages: [string[], boolean][] = [];
  let cursor: string | undefined;
  do {
    const page = await runSearch(
      target.deps,
      ops.id,
      { ...input, ...(cursor === undefined ? {} : { cursor }) },
      { passes: 2 },
    );
    pages.push([idsOf(page), page.partial]);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined && pages.length < 10);
  // Two stale, then one stale, then someone with three passes, then the last person.
  expect(pages).toEqual([
    [[], true],
    [[], true],
    [[many], true],
    [[oldest], false],
  ]);
});

it('doesn’t stop early for someone with no passes', async () => {
  await makeExpert();
  const many = await makeExpert();
  for (let i = 0; i < 3; i++) await saveResult(many, (await makeAssessment()).assessmentId, 90);
  const input = { ...NONE, score: { assessmentId: null, minimum: 80 } };
  // One person's three passes go over the limit, and nobody else has any.
  const page = await runSearch(target.deps, ops.id, input, { passes: 2 });
  expect(idsOf(page)).toEqual([many]);
  expect(page).toMatchObject({ nextCursor: null, partial: false });
});

it('never counts a saved fail towards the limit on saved passes', async () => {
  const { assessmentId } = await makeAssessment();
  const older = await makeExpert();
  await saveResult(older, assessmentId, 90);
  await saveResult(await makeExpert(), assessmentId, 95, { status: 'failed' });
  const input = { ...NONE, score: { assessmentId, minimum: 80 } };
  const page = await runSearch(target.deps, ops.id, input, { passes: 1 });
  expect(idsOf(page)).toEqual([older]);
  expect(page).toMatchObject({ nextCursor: null, partial: false });
});

it('compares exact times, even within the same millisecond', async () => {
  const { assessmentId } = await makeAssessment();
  const person = await makeExpert();
  const at = (micros: string) => sql`${`2026-06-01T00:00:00.000${micros}Z`}::timestamptz`;
  const sourceBaselineId = newId();
  const pass = {
    expertId: person,
    assessmentId,
    kind: 'project_test',
    status: 'passed',
    score: 90,
    decidedAt: at('100'),
  } as const;
  await db
    .insert(assessmentResultBaselines)
    .values({ ...pass, id: sourceBaselineId, updatedAt: at('100') });
  await db.insert(expertStepResults).values({ ...pass, sourceBaselineId });
  const filter = { score: { assessmentId, minimum: 80 } };
  expect(idsOf(await search(filter))).toEqual([person]);
  // To the millisecond it's a tie, which the project test would win. The fail is really newer.
  await db.insert(assessmentResultBaselines).values({
    ...pass,
    kind: 'assessment',
    status: 'failed',
    score: 20,
    decidedAt: at('900'),
    updatedAt: at('900'),
  });
  expect(idsOf(await search(filter))).toEqual([]);
});

it('checks 500 saved passes in one request, even if none of them count', async () => {
  const { assessmentId } = await makeAssessment();
  const oldest = await makeExpert();
  await saveResult(oldest, assessmentId, 90);
  const people = Array.from({ length: 500 }, () => newId());
  await db.insert(users).values(
    people.map((id) => ({
      id,
      role: 'expert' as const,
      email: `${id}@example.test`,
      passwordHash: 'not-a-real-hash',
      fullName: 'Pool Person',
    })),
  );
  const decidedAt = new Date('2026-06-01T00:00:00Z');
  const pass = { assessmentId, kind: 'assessment', status: 'passed', score: 90 } as const;
  const fail = { assessmentId, kind: 'project_test', status: 'failed', score: 20 } as const;
  const failedAt = new Date('2026-08-01T00:00:00Z');
  const sources = people.map((expertId) => ({ expertId, id: newId() }));
  await db
    .insert(assessmentResultBaselines)
    .values(sources.map((source) => ({ ...pass, ...source, decidedAt, updatedAt: decidedAt })));
  await db.insert(expertStepResults).values(
    sources.map(({ expertId, id }) => ({
      ...pass,
      expertId,
      decidedAt,
      sourceBaselineId: id,
    })),
  );
  // Each person has a newer fail that hasn't been saved as a result.
  await db
    .insert(assessmentResultBaselines)
    .values(
      people.map((expertId) => ({ ...fail, expertId, decidedAt: failedAt, updatedAt: failedAt })),
    );
  const score = { assessmentId, minimum: 80 };
  const first = await search({ score });
  expect(first).toMatchObject({ rows: [], partial: true });
  const second = await search({ score, cursor: first.nextCursor ?? '' });
  expect(idsOf(second)).toEqual([oldest]);
  expect(second.nextCursor).toBeNull();
}, 60_000);

it('continues from the previous group if it can’t check anyone in the next one', async () => {
  const { assessmentId } = await makeAssessment();
  const oldest = await makeExpert();
  await saveResult(oldest, assessmentId, 90);
  await db.insert(users).values(
    Array.from({ length: 499 }, () => newId()).map((id) => ({
      id,
      role: 'expert' as const,
      email: `${id}@example.test`,
      passwordHash: 'not-a-real-hash',
      fullName: 'Pool Person',
    })),
  );
  const newest = await makeExpert();
  await saveResult(newest, assessmentId, 90);
  const input: SearchInput = { ...NONE, score: { assessmentId, minimum: 80 } };
  const first = await runSearch(target.deps, ops.id, input, { passes: 1 });
  expect(idsOf(first)).toEqual([newest]);
  expect(first.partial).toBe(true);
  const cursor = first.nextCursor ?? '';
  const second = await runSearch(target.deps, ops.id, { ...input, cursor }, { passes: 1 });
  expect(idsOf(second)).toEqual([oldest]);
  expect(second).toMatchObject({ nextCursor: null, partial: false });

  // Once there's no time left, it doesn't even check if anyone is left.
  const stop = new AbortController();
  const stopped = watch((count) => {
    if (count === 3) stop.abort();
  });
  const nobody = { ...NONE, ...skills(['sql']) };
  await expect(
    runSearch({ ...stopped.deps, deadline: stop.signal }, ops.id, nobody, { batches: 1 }),
  ).rejects.toMatchObject({ reason: 'request_timeout' });
  // The time, people and their skills.
  expect(stopped.seen.queries).toBe(3);
});

it('only checks enough scores in a later group to finish the page', async () => {
  const { assessmentId } = await makeAssessment();
  const older: string[] = [];
  for (let i = 0; i < 3; i++) older.unshift(await makeExpert());
  await db.insert(users).values(
    Array.from({ length: 499 }, () => newId()).map((id) => ({
      id,
      role: 'expert' as const,
      email: `${id}@example.test`,
      passwordHash: 'not-a-real-hash',
      fullName: 'Pool Person',
    })),
  );
  const newest = await makeExpert();
  for (const id of [newest, ...older]) await saveResult(id, assessmentId, 90);
  const { seen, deps } = watch();
  const input = { ...NONE, score: { assessmentId, minimum: 80 }, limit: 1 };
  expect(idsOf(await runSearch(deps, ops.id, input))).toEqual([newest]);
  // The time, then people, saved results and one two-query score check for each group.
  expect(seen.queries).toBe(9);
});

it('allows 120 searches in 15 minutes for each ops user', async () => {
  for (let i = 0; i < 120; i++) expect((await post()).status).toBe(200);
  expect((await post()).error?.data.reason).toBe('rate_limited');
  const otherOps = await insertAccount(db, 'ops');
  const other = new TestBrowser(target);
  await other.signIn('ops', otherOps.email);
  expect((await other.mutate('ops', 'search.run', NONE)).status).toBe(200);
}, 60_000);

it('lists only what ops can search by, and says if a list is cut short', async () => {
  const { assessmentId } = await makeAssessment('Listed test');
  const draft = newId();
  await db.insert(assessments).values({
    id: draft,
    kind: 'quiz',
    title: 'Draft test',
    status: 'draft',
    createdBy: ops.id,
  });
  const used = await makeProject('Used project');
  const unused = await makeProject('Unused project');
  await db
    .insert(projectAssignments)
    .values({ projectId: used, expertId: await makeExpert(), assignedBy: ops.id });
  // Listing this one would show that someone left it for a private reason.
  const hidden = await makeProject('Private reason only');
  await db.insert(projectAssignments).values({
    projectId: hidden,
    expertId: await makeExpert(),
    assignedBy: ops.id,
    assignedAt: new Date(0),
    endedAt: new Date(1000),
    status: 'removed',
    removalReason: 'integrity',
  });
  const { data, raw } = await browser.query<{
    skills: string[];
    domains: string[];
    assessments: { id: string; title: string }[];
    projects: { id: string; name: string }[];
    more: { assessments: boolean; projects: boolean };
  }>('ops', 'search.options');
  expect(data?.skills).toContain('sql');
  expect(data?.domains).toContain('finance');
  expect(raw).not.toContain('"cfa"');
  expect(data?.assessments).toContainEqual({ id: assessmentId, title: 'Listed test' });
  expect(data?.assessments.map(({ id }) => id)).not.toContain(draft);
  expect(data?.projects).toContainEqual({ id: used, name: 'Used project' });
  expect(data?.projects.map(({ id }) => id)).not.toContain(unused);
  expect(data?.projects.map(({ id }) => id)).not.toContain(hidden);
  expect(data?.more).toEqual({ assessments: false, projects: false });

  // This is the last test, because these 201 tests and projects stay in the database.
  const person = await makeExpert();
  const many = Array.from({ length: 201 }, () => newId());
  await db.insert(assessments).values(
    many.map((id) => ({
      id,
      kind: 'quiz' as const,
      title: 'One of many',
      status: 'active' as const,
      createdBy: ops.id,
    })),
  );
  await db.insert(projects).values(
    many.map((id) => ({
      id,
      name: 'One of many',
      status: 'active' as const,
      createdBy: ops.id,
    })),
  );
  await db
    .insert(projectAssignments)
    .values(many.map((projectId) => ({ projectId, expertId: person, assignedBy: ops.id })));
  const full = await browser.query<NonNullable<typeof data>>('ops', 'search.options');
  expect(full.data?.assessments).toHaveLength(200);
  expect(full.data?.projects).toHaveLength(200);
  expect(full.data?.more).toEqual({ assessments: true, projects: true });
});
