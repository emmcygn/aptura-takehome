import {
  credentialReviews,
  cvParses,
  eraseExpertPersonalData,
  events,
  expertCvAttachments,
  expertProfiles,
  files,
  newId,
  profileFields,
  profileSuggestions,
  talentProfiles,
  users,
} from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Context } from '../../../context.js';
import { appRouter } from '../../../router.js';
import { sharedTags } from '../../../talent/shared.js';
import type { ProfileField } from '../../../talent/types.js';
import { createTestApp } from '../../../testing/app.js';
import { insertUser, useTestDatabase } from '../../../testing/database.js';
import { checkOutput } from './output.js';
import { claimParse, finishParse } from './parse-job.js';
import { demoOutput, PARSER_VERSIONS } from './reader.js';

const database = useTestDatabase();
const TEXT = `Senior analyst
I have 12 years of experience
Skills: SQL, Excel
Analyst, Sample Labs, 2015
BSc Maths, Example University
Certified Example Auditor`;
const stale = { code: 'CONFLICT', cause: { reason: 'stale_state' } };
const notFound = { code: 'NOT_FOUND' };

function caller(
  user: NonNullable<Context['user']>,
  env: Partial<Context['env']> = { CV_PARSING: 'demo' },
) {
  const { deps } = createTestApp(database.db, { env });
  return appRouter.createCaller({
    ...deps,
    user,
    site: user.role,
    wrongSite: false,
    requestId: newId(),
    http: { ip: '127.0.0.1', userAgent: null, token: null, setToken() {} },
  }).profiles;
}

async function setUp(read = true, version: string = PARSER_VERSIONS.anthropic) {
  const { db } = database;
  const expert = await insertUser(db, 'expert');
  const expertId = expert.id;
  async function attach(minutesAgo = 0) {
    const fileId = newId();
    const at = new Date(Date.now() - minutesAgo * 60_000);
    await db.insert(files).values({
      id: fileId,
      ownerUserId: expertId,
      kind: 'cv',
      storageKey: `test/${fileId}`,
      contentType: 'text/plain',
      sizeBytes: 10,
      uploadedAt: at,
      checkedAt: at,
    });
    await db.insert(expertCvAttachments).values({ expertId, fileId, firstAttachedAt: at });
    await db
      .update(expertProfiles)
      .set({ cvFileId: fileId })
      .where(eq(expertProfiles.userId, expertId));
    return { expertId, fileId };
  }
  async function finish(
    cv: Awaited<ReturnType<typeof attach>>,
    outcome?: Parameters<typeof finishParse>[2],
  ) {
    const claim = await claimParse(db, cv);
    if (claim === null) throw new Error('not claimed');
    const profile = checkOutput(
      {
        ...demoOutput(''),
        headline: { quote: 'Senior analyst' },
        yearsExperience: { value: 12, quote: '12 years of experience' },
        skills: [
          { value: 'sql', quote: 'SQL, Excel' },
          { value: 'excel', quote: 'SQL, Excel' },
        ],
        credentials: [{ value: 'Certified Example Auditor', quote: 'Certified Example Auditor' }],
        experience: [
          {
            title: 'Analyst',
            organisation: 'Sample Labs',
            start: '2015',
            end: null,
            current: false,
            quote: 'Analyst, Sample Labs, 2015',
          },
        ],
        education: [
          {
            qualification: 'BSc Maths',
            institution: 'Example University',
            quote: 'BSc Maths, Example University',
          },
        ],
      },
      TEXT,
    );
    const coverage = { pages: null, unreadablePages: [], partial: false };
    const ready = { kind: 'ready', text: TEXT, coverage, profile, version } as const;
    expect(await finishParse(db, claim, outcome ?? ready)).toBe(true);
    return claim.parseId;
  }
  const first = await attach();
  const parseId = read ? await finish(first) : '';
  const mine = caller(expert);
  return {
    db,
    expert,
    expertId,
    parseId,
    mine,
    attach,
    finish,
    async suggestion(field: ProfileField) {
      const { suggestions, revision } = await mine.cvReview();
      const found = suggestions.find((item) => item.field === field);
      if (found === undefined) throw new Error(`No ${field} suggestion`);
      return { ...found, input: { suggestionId: found.id, expectedRevision: revision } };
    },
    async field(name: ProfileField) {
      const [row] = await db
        .select()
        .from(profileFields)
        .where(and(eq(profileFields.expertId, expertId), eq(profileFields.field, name)));
      return row;
    },
    async state() {
      const [core] = await db
        .select()
        .from(expertProfiles)
        .where(eq(expertProfiles.userId, expertId));
      const fields = await db
        .select()
        .from(profileFields)
        .where(eq(profileFields.expertId, expertId));
      const [talent] = await db
        .select()
        .from(talentProfiles)
        .where(eq(talentProfiles.expertId, expertId));
      const saved = await db.select().from(events).where(eq(events.expertId, expertId));
      return { core, fields, revision: talent?.revision ?? 0, events: saved };
    },
  };
}

describe('reading the review', () => {
  it('shows only the owner their suggestions and exact quotes', async () => {
    const t = await setUp();
    const review = await t.mine.cvReview();
    expect(review).toMatchObject({ state: 'ready', isDemo: false, revision: 0 });
    expect(review.suggestions.map(({ field }) => field)).toEqual([
      'headline',
      'years_experience',
      'skills',
      'credentials',
      'experience',
      'education',
    ]);
    for (const { items, status } of review.suggestions) {
      expect(status).toBe('open');
      for (const { quote } of items) expect(TEXT).toContain(quote);
    }
    // Skills and fields say how to show them. The value and the exact quote don't change.
    expect(review.suggestions.find(({ field }) => field === 'skills')?.items).toEqual([
      { value: 'sql', quote: 'SQL, Excel', label: 'SQL' },
      { value: 'excel', quote: 'SQL, Excel', label: 'Excel' },
    ]);
    for (const { field, items } of review.suggestions) {
      if (field === 'skills' || field === 'domains') continue;
      for (const item of items) expect(item).not.toHaveProperty('label');
    }
    // Positions, scores and the full text stay on the server.
    expect(JSON.stringify(review)).not.toMatch(/confidence|start":\d|strength/);
    const other = caller(await insertUser(t.db, 'expert'));
    expect(await other.cvReview()).toMatchObject({ state: 'no_cv', suggestions: [] });
    const ops = caller(await insertUser(t.db, 'ops'));
    await expect(ops.cvReview()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('shows ops and ranking nothing until the expert accepts it', async () => {
    const t = await setUp();
    const ops = caller(await insertUser(t.db, 'ops'));
    const seen = () => ops.getForOps({ expertId: t.expertId });
    expect((await seen()).profile.values).toEqual({ skills: [], domains: [] });
    expect(JSON.stringify(await seen())).not.toMatch(/analyst|auditor|sample labs/i);
    const { input } = await t.suggestion('skills');
    await t.mine.decideCvSuggestion({ ...input, decision: 'accept' });
    expect((await seen()).profile.values.skills.map(({ value }) => value).sort()).toEqual([
      'excel',
      'sql',
    ]);
  });

  it('labels demo results, and anything from a version it does not know', async () => {
    for (const version of [PARSER_VERSIONS.demo, 'something-else']) {
      const t = await setUp(true, version);
      expect((await t.mine.cvReview()).isDemo).toBe(true);
    }
  });

  it('says what is happening, without private data', async () => {
    const t = await setUp(false);
    const states: string[] = [];
    const add = async () => {
      const review = await t.mine.cvReview();
      expect(review.suggestions).toEqual([]);
      states.push(review.reason === null ? review.state : `${review.state}:${review.reason}`);
    };
    await add();
    await t.finish(await t.attach(), { kind: 'failed', code: 'encrypted' });
    await add();
    await t.finish(await t.attach(), { kind: 'failed', code: 'unavailable' });
    await add();
    const cv = await t.attach();
    await add();
    await claimParse(t.db, cv);
    await add();
    expect(states).toEqual([
      'waiting',
      'unreadable:encrypted',
      'failed:unavailable',
      'out_of_date',
      'waiting',
    ]);

    const old = await setUp(false);
    await old.attach(60);
    expect((await old.mine.cvReview()).state).toBe('not_read');

    const none = await setUp(false);
    const [file] = await none.db.select().from(files).where(eq(files.ownerUserId, none.expertId));
    await none.finish(
      { expertId: none.expertId, fileId: file?.id ?? '' },
      {
        kind: 'ready',
        text: TEXT,
        coverage: { pages: 2, unreadablePages: [2], partial: true },
        profile: checkOutput(demoOutput(''), TEXT),
        version: PARSER_VERSIONS.anthropic,
      },
    );
    expect(await none.mine.cvReview()).toMatchObject({ state: 'no_suggestions', isPartial: true });
  });

  it('hides everything, and refuses decisions, when it is off', async () => {
    const t = await setUp();
    const { input } = await t.suggestion('headline');
    const off = caller(t.expert, {});
    expect(await off.cvReview()).toEqual({
      state: 'off',
      reason: null,
      isDemo: false,
      isPartial: false,
      revision: 0,
      suggestions: [],
    });
    await expect(off.decideCvSuggestion({ ...input, decision: 'accept' })).rejects.toMatchObject(
      notFound,
    );
    expect(await t.field('headline')).toBeUndefined();
  });

  it.each(['suspended', 'blocked', 'erased'] as const)(
    'shows nothing and saves nothing for a %s expert',
    async (how) => {
      const t = await setUp();
      const { input } = await t.suggestion('headline');
      if (how === 'erased') {
        await t.db.transaction((tx) =>
          eraseExpertPersonalData(tx, t.expertId, { actorUserId: null }),
        );
      } else if (how === 'blocked') {
        await t.db
          .update(expertProfiles)
          .set({ poolStatus: 'blocked' })
          .where(eq(expertProfiles.userId, t.expertId));
      } else {
        await t.db.update(users).set({ status: how }).where(eq(users.id, t.expertId));
      }
      const refused = { code: 'FORBIDDEN', cause: { reason: 'account_blocked' } };
      await expect(t.mine.cvReview()).rejects.toMatchObject(refused);
      for (const decision of ['accept', 'reject'] as const) {
        await expect(t.mine.decideCvSuggestion({ ...input, decision })).rejects.toMatchObject(
          refused,
        );
      }
      expect(await t.field('headline')).toBeUndefined();
    },
  );
});

describe('deciding', () => {
  it('accepts skills as the expert’s own, with no quote as proof, and only once', async () => {
    const t = await setUp();
    const { input } = await t.suggestion('skills');
    const accept = () => t.mine.decideCvSuggestion({ ...input, decision: 'accept' });
    expect(await accept()).toMatchObject({ status: 'added', changed: true });
    const after = await t.state();
    expect(after.core?.skills.slice().sort()).toEqual(['excel', 'sql']);
    expect(after.revision).toBe(2);
    expect(after.events.map(({ type, payload }) => [type, payload])).toEqual([
      ['profile.shared_facts_changed', { field: 'skills' }],
      ['profile.shared_facts_changed', { field: 'skills' }],
    ]);
    const tags = (await t.field('skills'))?.value as { source: object }[];
    for (const { source } of tags) {
      expect(source).toMatchObject({ origin: 'expert', parseId: null, evidence: [] });
    }
    // Repeats, and different later decisions, change nothing.
    for (const decision of ['accept', 'reject'] as const) {
      expect(await t.mine.decideCvSuggestion({ ...input, decision })).toMatchObject({
        status: 'added',
        changed: false,
      });
    }
    expect(await t.state()).toEqual(after);
  });

  it('saves one result when Accept, Reject and Edit arrive at once', async () => {
    const t = await setUp();
    const { input } = await t.suggestion('headline');
    const edited = { field: 'headline' as const, value: 'My title' };
    const results = await Promise.all([
      t.mine.decideCvSuggestion({ ...input, decision: 'accept' }),
      t.mine.decideCvSuggestion({ ...input, decision: 'reject' }),
      t.mine.decideCvSuggestion({ ...input, decision: 'edit', edited }),
      t.mine.decideCvSuggestion({ ...input, decision: 'accept' }),
    ]);
    expect(results.filter(({ changed }) => changed)).toHaveLength(1);
    expect(new Set(results.map(({ status }) => status)).size).toBe(1);
    const { revision } = await t.state();
    expect(revision).toBe(results[0]?.status === 'kept' ? 0 : 1);
  });

  it('keeps the quote for an accepted value, but not for an edited one', async () => {
    const t = await setUp();
    const accepted = await t.suggestion('experience');
    await t.mine.decideCvSuggestion({ ...accepted.input, decision: 'accept' });
    expect(await t.field('experience')).toMatchObject({
      protected: true,
      sourceParseId: t.parseId,
      value: [
        {
          value: { title: 'Analyst', organisation: 'Sample Labs' },
          source: { origin: 'cv', evidence: [{ quote: 'Analyst, Sample Labs, 2015' }] },
        },
      ],
    });
    const { input } = await t.suggestion('headline');
    const edited = { field: 'headline' as const, value: 'Chief analyst' };
    expect(await t.mine.decideCvSuggestion({ ...input, decision: 'edit', edited })).toMatchObject({
      status: 'added',
    });
    expect(await t.field('headline')).toMatchObject({
      sourceParseId: null,
      value: {
        value: 'Chief analyst',
        source: { origin: 'expert', parseId: null, checkedAt: null, evidence: [] },
      },
    });
  });

  it('changes nothing on the profile for Reject, even if the profile changed', async () => {
    const t = await setUp();
    const { input } = await t.suggestion('skills');
    await t.mine.addTerm({ field: 'skills', tag: 'python', shown: 'none', expectedRevision: 0 });
    const before = await t.state();
    expect(await t.mine.decideCvSuggestion({ ...input, decision: 'reject' })).toMatchObject({
      status: 'kept',
      changed: true,
    });
    expect(await t.state()).toEqual(before);
  });

  it('can keep part of a list, but only known terms, and all or nothing', async () => {
    const t = await setUp();
    const { input } = await t.suggestion('skills');
    const save = (value: string[]) =>
      t.mine.decideCvSuggestion({
        ...input,
        decision: 'edit',
        edited: { field: 'skills', value },
      });
    const before = await t.state();
    await expect(save(['sql', 'not a real skill'])).rejects.toMatchObject({
      cause: { reason: 'unknown_term' },
    });
    expect(await t.state()).toEqual(before);
    await save(['excel', 'excel']);
    expect((await t.state()).core?.skills).toEqual(['excel']);
  });

  it('refuses a changed profile, a wrong field and broken input', async () => {
    const t = await setUp();
    const { input } = await t.suggestion('headline');
    const decide = (over: object) =>
      t.mine.decideCvSuggestion({ ...input, decision: 'accept', ...over } as never);
    await expect(decide({ expectedRevision: 7 })).rejects.toMatchObject(stale);
    const wrong = { field: 'summary', value: 'text' };
    await expect(decide({ decision: 'edit', edited: wrong })).rejects.toMatchObject(stale);
    for (const over of [
      { decision: 'edit' },
      { edited: wrong },
      { decision: 'edit', edited: { field: 'headline', value: 'x'.repeat(201) } },
      { decision: 'edit', edited: { field: 'skills', value: [] } },
      { extra: true },
    ]) {
      await expect(decide(over)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect((await t.suggestion('headline')).status).toBe('open');
  });

  it('refuses another expert’s suggestion, and ops', async () => {
    const t = await setUp();
    const { input } = await t.suggestion('headline');
    const request = { ...input, decision: 'accept' } as const;
    const other = caller(await insertUser(t.db, 'expert'));
    await expect(other.decideCvSuggestion(request)).rejects.toMatchObject(notFound);
    const ops = caller(await insertUser(t.db, 'ops'));
    await expect(ops.decideCvSuggestion(request)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await t.field('headline')).toBeUndefined();
  });

  it('refuses an old CV’s suggestion as soon as a newer CV is attached', async () => {
    const t = await setUp();
    const { input } = await t.suggestion('headline');
    const newer = await t.attach();
    await expect(t.mine.decideCvSuggestion({ ...input, decision: 'accept' })).rejects.toMatchObject(
      stale,
    );
    expect(await t.mine.cvReview()).toMatchObject({ state: 'out_of_date', suggestions: [] });
    await t.finish(newer);
    expect(await t.mine.decideCvSuggestion({ ...input, decision: 'accept' })).toMatchObject({
      status: 'superseded',
      changed: false,
    });
    expect(await t.field('headline')).toBeUndefined();
  });

  it('keeps what was accepted when a newer CV is read, and never replaces it', async () => {
    const t = await setUp();
    const { input } = await t.suggestion('headline');
    await t.mine.decideCvSuggestion({ ...input, decision: 'accept' });
    const before = await t.field('headline');
    await t.finish(await t.attach());
    expect(await t.field('headline')).toEqual(before);
    expect((await t.suggestion('headline')).status).toBe('open');
    const again = await t.suggestion('headline');
    expect(await t.mine.decideCvSuggestion({ ...again.input, decision: 'accept' })).toMatchObject({
      status: 'replaced',
    });
  });

  it('never lets credentials, degrees or jobs change ranking or what ops sees', async () => {
    const t = await setUp();
    const before = await t.state();
    for (const field of ['credentials', 'education', 'experience', 'years_experience'] as const) {
      const { input } = await t.suggestion(field);
      await t.mine.decideCvSuggestion({ ...input, decision: 'accept' });
    }
    const after = await t.state();
    expect(after.core).toEqual(before.core);
    expect(after.events).toEqual(before.events);
    for (const field of ['skills', 'domains'] as const) {
      expect(sharedTags(field, (await t.field(field))?.value ?? [], [])).toEqual([]);
    }
    const reviews = await t.db
      .select()
      .from(credentialReviews)
      .where(eq(credentialReviews.expertId, t.expertId));
    expect(reviews).toEqual([]);
    const [parse] = await t.db.select().from(cvParses).where(eq(cvParses.id, t.parseId));
    expect(parse?.status).toBe('ready');
    const rows = await t.db
      .select()
      .from(profileSuggestions)
      .where(eq(profileSuggestions.parseId, t.parseId));
    expect(rows.filter(({ status }) => status === 'open')).toHaveLength(2);
  });
});
