import {
  createDb,
  events,
  expertProfiles,
  notifications,
  outboxMessages,
  profileFields,
  projects,
  talentProfiles,
  users,
  type Db,
} from '@aptura/db';
import { SEED_EMAILS, seed } from '@aptura/db/seed';
import { createTestDatabase, loadTestEnv } from '@aptura/db/testing';
import { MemoryQueue } from '@aptura/ports';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { relayOnce } from '../../core/jobs/relay.js';
import { bindDemoHooks } from '../../core/module-hooks.js';
import { buildJobHandlers } from '../../job-handlers.js';
import { canonicalTag, isKnownTerm } from '../../talent/taxonomy/index.js';
import { createTestApp } from '../../testing/app.js';
import { silentLogger } from '../../testing/logger.js';
import { addDemoTerms, DEMO_TERMS } from './demo.js';
import { changeTerm, readMyTerms, readSharedTerms } from './picker.js';

/** A new database for each test, seeded like a local reset. */
async function withSeed(work: (db: Db) => Promise<void>) {
  const env = loadTestEnv();
  const database = await createTestDatabase(env.DATABASE_URL);
  const db = createDb(database.url);
  try {
    await seed(db, { password: 'local-reset-test-only' });
    await work(db);
  } finally {
    await db.$client.end();
    await database.drop();
  }
}

const EXCLUDED = ['farid.haddad@example.com', 'farid.haddad+apply@example.com'];
const INES = 'ines.castillo@example.com';

async function idOf(db: Db, email: string) {
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (user === undefined) throw new Error('no demo account');
  return user.id;
}

const saved = async (db: Db) => ({
  talent: await db.select().from(talentProfiles).orderBy(talentProfiles.expertId),
  fields: await db
    .select()
    .from(profileFields)
    .orderBy(profileFields.expertId, profileFields.field),
  core: await db.select().from(expertProfiles).orderBy(expertProfiles.userId),
  changes: await db
    .select()
    .from(events)
    .where(eq(events.type, 'profile.shared_facts_changed'))
    .orderBy(events.id),
  jobs: await db.select().from(outboxMessages).orderBy(outboxMessages.id),
});

const total = DEMO_TERMS.reduce((sum, { terms }) => sum + terms.length, 0);

it('lists exactly the fifty-three demo experts, with known terms and no repeats', () => {
  expect(DEMO_TERMS.map(({ email }) => email).sort()).toEqual(
    SEED_EMAILS.experts.filter((email) => !EXCLUDED.includes(email)).sort(),
  );
  expect(DEMO_TERMS).toHaveLength(53);
  for (const { email, terms } of DEMO_TERMS) {
    expect(new Set(terms.map(({ field, tag }) => `${field}:${tag}`)).size).toBe(terms.length);
    expect(terms.length, email).toBeLessThanOrEqual(5);
    for (const { field, tag } of terms) {
      const kind = field === 'skills' ? 'skill' : 'domain';
      expect(isKnownTerm(tag, kind) && canonicalTag(tag, kind) === tag, `${email} ${tag}`).toBe(
        true,
      );
    }
  }
  // The browser test adds this one.
  const ines = DEMO_TERMS.find(({ email }) => email === INES);
  expect(ines?.terms.map(({ tag }) => tag)).not.toContain('financial modelling');
});

it('adds each term as the expert, like the picker, and a rerun changes nothing', async () => {
  await withSeed(async (db) => {
    const before = await saved(db);
    const hook = bindDemoHooks(db, () => Promise.resolve([])).find(
      ({ name }) => name === 'profiles.demo_terms',
    );
    expect(hook?.cvContents).toBeUndefined();
    await hook?.afterCoreSeed?.({ db });

    for (const { email, terms } of DEMO_TERMS) {
      const id = await idOf(db, email);
      const { profile } = await readSharedTerms({ db }, id);
      for (const field of ['skills', 'domains'] as const) {
        expect(profile.values[field].map(({ value }) => value).sort(), email).toEqual(
          terms
            .filter((term) => term.field === field)
            .map(({ tag }) => tag)
            .sort(),
        );
      }
      const mine = await readMyTerms({ db }, id);
      expect(mine.profile.revision).toBe(terms.length);
    }
    for (const email of EXCLUDED) {
      const { profile } = await readSharedTerms({ db }, await idOf(db, email));
      expect(profile.values).toEqual({ skills: [], domains: [] });
    }

    const after = await saved(db);
    expect(after.talent).toHaveLength(53);
    expect(after.changes).toHaveLength(total);
    for (const change of after.changes) {
      expect(change).toMatchObject({
        actorUserId: change.expertId,
        actorRole: 'expert',
        subjectId: change.expertId,
      });
      expect(Object.keys(change.payload as object)).toEqual(['field']);
    }
    // Nothing else about anyone's core profile changes, and no seeded term is lost.
    const coreOf = ({ core }: typeof after) =>
      core.map(({ skills, domains, updatedAt: _updatedAt, ...rest }) => ({
        ...rest,
        skills: [...skills].sort(),
        domains: [...domains].sort(),
      }));
    const added = coreOf(after);
    for (const [index, row] of coreOf(before).entries()) {
      expect({ ...added[index], skills: null, domains: null }).toEqual({
        ...row,
        skills: null,
        domains: null,
      });
      expect(added[index]?.skills).toEqual(expect.arrayContaining(row.skills));
      expect(added[index]?.domains).toEqual(expect.arrayContaining(row.domains));
    }

    await hook?.afterCoreSeed?.({ db });
    expect(await saved(db)).toEqual(after);
  });
});

it('ranks the demo experts for a demo project, and leaves Ines a useful skill to add', async () => {
  await withSeed(async (db) => {
    await addDemoTerms(db);
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.name, 'Financial model evaluation'));
    if (project === undefined) throw new Error('no demo project');
    const app = createTestApp(db);
    try {
      const ines = await idOf(db, INES);
      const rank = async () =>
        (await app.deps.seams.matching.rank({ projectId: project.id, limit: 50 })).find(
          ({ expertId }) => expertId === ines,
        );
      const first = await rank();
      expect(first?.reasons).toContainEqual({
        label: 'Financial modelling',
        detail: 'No matching skill',
        weight: 0,
      });
      const { profile } = await readMyTerms({ db }, ines);
      await changeTerm({ db }, ines, {
        field: 'skills',
        tag: 'financial modelling',
        decision: 'add',
        shown: 'unknown',
        expectedRevision: profile.revision,
      });
      const second = await rank();
      expect(second?.score).toBeGreaterThan(first?.score ?? 100);
    } finally {
      await app.app.close();
    }
  });
});

it('keeps what someone changed later, including a removal', async () => {
  await withSeed(async (db) => {
    await addDemoTerms(db);
    const demo = DEMO_TERMS[0];
    const term = demo?.terms[0];
    if (demo === undefined || term === undefined) throw new Error('no demo term');
    const id = await idOf(db, demo.email);
    const change = async (input: object) =>
      changeTerm({ db }, id, {
        expectedRevision: (await readMyTerms({ db }, id)).profile.revision,
        ...input,
      } as Parameters<typeof changeTerm>[2]);
    await change({ ...term, decision: 'remove' });
    await change({ field: 'skills', tag: 'excel', decision: 'add', shown: 'none' });
    const before = await saved(db);
    await addDemoTerms(db);
    expect(await saved(db)).toEqual(before);
  });
});

it('changes nothing if an account is missing or can’t be used', async () => {
  for (const spoil of [
    (db: Db) =>
      db
        .update(users)
        .set({ status: 'deactivated' })
        .where(eq(users.email, 'keiko.tanaka@example.com')),
    (db: Db) =>
      db
        .update(users)
        .set({ email: 'someone.else@example.com' })
        .where(eq(users.email, 'keiko.tanaka@example.com')),
  ]) {
    await withSeed(async (db) => {
      await spoil(db);
      const before = await saved(db);
      await expect(addDemoTerms(db)).rejects.toThrow('Demo expert 10 is missing or not active');
      expect(await saved(db)).toEqual(before);
    });
  }
});

it('fails after a partial run, leaves unclear terms alone, and a clean reset fixes it', async () => {
  await withSeed(async (db) => {
    const second = DEMO_TERMS[1];
    const term = second?.terms[0];
    if (second === undefined || term === undefined) throw new Error('no demo term');
    // Only one of this expert's terms was saved before the first run stopped.
    await changeTerm({ db }, await idOf(db, second.email), {
      ...term,
      decision: 'add',
      shown: 'unknown',
      expectedRevision: 0,
    });
    const before = await saved(db);
    const failed = await addDemoTerms(db).catch((error: unknown) => error);
    expect(failed).toEqual(
      new Error(
        `Demo terms are unclear: ${second.terms
          .slice(1)
          .map(({ field, tag }) => `expert 2 ${field} ${tag}`)
          .join(', ')}. Nothing was changed. Reset the local data.`,
      ),
    );
    expect(await saved(db)).toEqual(before);
  });
  await withSeed(async (db) => {
    await addDemoTerms(db);
    expect((await saved(db)).changes).toHaveLength(total);
  });
});

it('queues one job for each term, and the jobs send nothing', async () => {
  await withSeed(async (db) => {
    const before = await db.select({ id: outboxMessages.id }).from(outboxMessages);
    const notified = await db.select().from(notifications);
    await addDemoTerms(db);
    const known = new Set(before.map(({ id }) => id));
    const added = (await db.select().from(outboxMessages)).filter(({ id }) => !known.has(id));
    expect(added.map(({ jobName }) => jobName)).toEqual(
      Array.from({ length: total }, () => 'notification.dispatch'),
    );

    const queue = new MemoryQueue();
    const app = createTestApp(db);
    const stop = new AbortController();
    try {
      for (let sent = -1; sent !== 0;) {
        ({ sent } = await relayOnce({ db, queue, log: silentLogger }));
      }
      const consuming = queue.consume(buildJobHandlers(app.deps), stop.signal);
      try {
        const ids = added.map(({ id }) => id);
        await vi.waitFor(
          async () => {
            const open = and(inArray(outboxMessages.id, ids), isNull(outboxMessages.completedAt));
            expect(await db.$count(outboxMessages, open)).toBe(0);
          },
          { timeout: 10_000 },
        );
      } finally {
        stop.abort();
        await consuming;
      }
      expect(await db.select().from(notifications)).toEqual(notified);
      const after = await db.select({ id: outboxMessages.id }).from(outboxMessages);
      expect(after).toHaveLength(before.length + total);
    } finally {
      await app.app.close();
    }
  });
});
