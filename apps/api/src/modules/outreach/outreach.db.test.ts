import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from '@aptura/domain';
import {
  contactSuppressions,
  events,
  outboxMessages,
  outreachEnrollments,
  prospectMerges,
  prospectReviewPairs,
  prospects,
  prospectSourceRecords,
  users,
  type Db,
} from '@aptura/db';
import { MemoryEmail } from '@aptura/ports';
import { and, asc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { silentLogger } from '../../testing/logger.js';
import { createTestApp, insertAccount, TestBrowser, TEST_PASSWORD } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { runDedupToEnd, seedProspects } from './demo.js';
import { createSource, importRecords, markAllUnchecked, resolveRoot } from './identity.js';
import { deliverEmail, startOutreach } from './outreach.js';
import { getProspect, listProspects } from './queries.js';
import { agentBatch } from './seed-data.js';

const database = useTestDatabase();
let db: Db;
let ops: { id: string; email: string };

/** The live person a seeded source row belongs to today. */
async function rootOfEmail(email: string): Promise<string> {
  const [record] = await db
    .select({ personId: prospectSourceRecords.personId })
    .from(prospectSourceRecords)
    .where(eq(prospectSourceRecords.emailNorm, email));
  if (record === undefined) throw new Error(`no record for ${email}`);
  const root = await resolveRoot(db, record.personId);
  if (root === undefined) throw new Error('no root');
  return root;
}

async function snapshot() {
  return {
    prospects: await db
      .select({ id: prospects.id, mergedInto: prospects.mergedInto })
      .from(prospects)
      .orderBy(asc(prospects.id)),
    merges: (await db.select().from(prospectMerges)).length,
    review: (await db.select().from(prospectReviewPairs)).length,
  };
}

const env = () => createTestApp(db).deps.env;

beforeAll(async () => {
  db = database.db;
  ops = await insertAccount(db, 'ops');
  // The core seed's experts who also appear in the referral source.
  for (const [email, fullName] of [
    ['ines.castillo@example.com', 'Ines Castillo'],
    ['jonas.weber@example.com', 'Jonas Weber'],
    ['keiko.tanaka@example.com', 'Keiko Tanaka'],
  ] as const) {
    await db.insert(users).values({ role: 'expert', email, fullName, passwordHash: 'x' });
  }
  await seedProspects(db);
});

describe('the seeded dedup run', () => {
  it('merges the designed overlaps and keeps the NPI conflict apart', async () => {
    const same = async (a: string, b: string) =>
      expect(await rootOfEmail(a)).toBe(await rootOfEmail(b));
    await same('marisol.quintaberry@example.com', 'marisol.quintaberry@example.com');
    await same('thaddeus@example.com', 't.mallowmere@example.com'); // LinkedIn
    await same('tobias.wrenfield@example.com', 'twrenfield@example.com'); // NPI
    await same('ingrid.sorrelhaven@example.com', 'isorrelhaven@example.com'); // ORCID
    await same('ottilie.b@example.com', 'tillie.brackenbury@example.com'); // phone
    await same('robert.chen@example.com', 'bobchen.md@example.com'); // Robert / Bob
    await same('jalvarez@example.com', 'jose.alvarez@example.com'); // accents
    await same('percival.windlecombe@example.com', 'pw@example.com'); // three sources
    expect(await rootOfEmail('daniel.price@example.com')).not.toBe(
      await rootOfEmail('dprice.neuro@example.com'),
    );

    const rules = await db
      .select({ rule: prospectMerges.rule, count: sql<number>`count(*)::int` })
      .from(prospectMerges)
      .groupBy(prospectMerges.rule);
    expect(Object.fromEntries(rules.map(({ rule, count }) => [rule, count]))).toEqual({
      exact_email: 2,
      exact_linkedin: 2,
      exact_npi: 1,
      exact_orcid: 1,
      exact_phone: 1,
      fuzzy_score: 2,
    });
  });

  it('lists one row per person with every source and the merged-ID count', async () => {
    const list = await listProspects(db, { search: 'Windlecombe', limit: 10 });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ mergedCount: 2, possibleDuplicate: false });
    expect(list.items[0]?.sources).toHaveLength(3);
    const flagged = await listProspects(db, { search: 'Fernsby', limit: 10 });
    expect(flagged.items.map(({ possibleDuplicate }) => possibleDuplicate)).toEqual([true, true]);
  });

  it('queues the near misses for review and flags them, without merging', async () => {
    const pairs = await db.select().from(prospectReviewPairs);
    const roots = new Set([
      await rootOfEmail('maria.gonzalez@example.com'),
      await rootOfEmail('mgruiz@example.com'),
      await rootOfEmail('priya.fernsby@example.com'),
      await rootOfEmail('p.fernsby@example.com'),
    ]);
    expect(roots.size).toBe(4);
    expect(
      pairs.filter((pair) => roots.has(pair.prospectA) && roots.has(pair.prospectB)),
    ).toHaveLength(2);
    for (const pair of pairs) {
      expect(pair.score).toBeGreaterThanOrEqual(0.75);
      expect(pair.score).toBeLessThan(0.92);
    }
  });

  it('links the three seeded experts who were already in a source, by email', async () => {
    const converted = await db
      .select({ id: prospects.id })
      .from(prospects)
      .where(eq(prospects.status, 'converted'));
    expect(converted).toHaveLength(3);
  });

  it('changes nothing when the dedup job runs again over everyone', async () => {
    const before = await snapshot();
    await db.transaction((tx) => markAllUnchecked(tx));
    const totals = await runDedupToEnd(db);
    expect(totals).toMatchObject({ merged: 0, linked: 0 });
    expect(await snapshot()).toEqual(before);
  });
});

describe('stable IDs', () => {
  it('keeps every merged ID, and resolves it to the older survivor with the merge log', async () => {
    const [merge] = await db.select().from(prospectMerges).limit(1);
    if (merge === undefined) throw new Error('no merge');
    const [from] = await db.select().from(prospects).where(eq(prospects.id, merge.fromId));
    const [to] = await db.select().from(prospects).where(eq(prospects.id, merge.toId));
    expect(from?.mergedInto).toBe(merge.toId);
    expect(to?.mergedInto).toBeNull();
    expect(to!.firstSeenAt.getTime()).toBeLessThanOrEqual(from!.firstSeenAt.getTime());
    const view = await getProspect(db, merge.fromId);
    expect(view).toMatchObject({ id: merge.toId, redirected: true });
    expect(view?.merges.map(({ rule }) => rule)).toContain(merge.rule);
    expect(view?.records.length).toBeGreaterThanOrEqual(2);
    expect(
      new Set(view?.records.map(({ sourceLabel }) => sourceLabel)).size,
    ).toBeGreaterThanOrEqual(1);
  });

  it('merges Lena Ortiz live when the sourcing agent finds her again, and never reuses an ID', async () => {
    const lena = await rootOfEmail('lena.ortiz@example.com');
    const before = await db.select({ id: prospects.id }).from(prospects);
    await db.transaction(async (tx) => {
      const sourceId = await createSource(tx, {
        kind: 'agent_run',
        label: 'Sourcing agent run 1 (stub)',
        createdBy: ops.id,
      });
      await importRecords(tx, { sourceId, rows: agentBatch(1), actor: { id: ops.id } });
    });
    const totals = await runDedupToEnd(db);
    expect(totals.merged).toBe(3);
    expect(await rootOfEmail('l.ortiz@example.com')).toBe(lena);
    const view = await getProspect(db, lena);
    expect(view?.records.map(({ sourceLabel }) => sourceLabel).sort()).toEqual([
      'Conference speakers 2026',
      'Sourcing agent run 1 (stub)',
    ]);
    const after = await db.select({ id: prospects.id }).from(prospects);
    expect(after.length).toBe(before.length + agentBatch(1).length);
    expect(new Set(after.map(({ id }) => id)).size).toBe(after.length);
  });
});

describe('outreach and sign-up', () => {
  it('refuses a second send to the same person and campaign, and a suppressed person', async () => {
    const target = await rootOfEmail('orla.tumbledown@example.com').catch(() => undefined);
    const person =
      target ??
      (
        await db
          .select({ id: prospects.id })
          .from(prospects)
          .where(and(isNull(prospects.mergedInto), eq(prospects.status, 'new')))
          .limit(1)
      )[0]!.id;
    const send = (campaign: string) =>
      startOutreach(db, {
        actorUserId: ops.id,
        prospectIds: [person],
        templateKey: 'outreach.first_touch',
        campaign,
      });
    expect((await send('Guard test')).results).toEqual([{ prospectId: person, outcome: 'queued' }]);
    expect((await send('Guard test')).results).toEqual([
      { prospectId: person, outcome: 'already_enrolled' },
    ]);
    await db.insert(contactSuppressions).values({ prospectId: person, reason: 'manual' });
    expect((await send('Another campaign')).results).toEqual([
      { prospectId: person, outcome: 'suppressed' },
    ]);
  });

  it('sends once with an unsubscribe header, and links the prospect when they sign up', async () => {
    const lena = await rootOfEmail('lena.ortiz@example.com');
    const { results } = await startOutreach(db, {
      actorUserId: ops.id,
      prospectIds: [lena],
      templateKey: 'outreach.first_touch',
      campaign: 'Oncology Q4',
    });
    expect(results[0]?.outcome).toBe('queued');
    const [enrollment] = await db
      .select()
      .from(outreachEnrollments)
      .where(
        and(
          eq(outreachEnrollments.prospectId, lena),
          eq(outreachEnrollments.campaign, 'Oncology Q4'),
        ),
      );
    if (enrollment === undefined) throw new Error('no enrollment');
    const queued = await db
      .select({ payload: outboxMessages.payload })
      .from(outboxMessages)
      .where(eq(outboxMessages.jobName, 'outreach.deliver_email'));
    expect(queued.map(({ payload }) => payload)).toContainEqual({ enrollmentId: enrollment.id });

    const email = new MemoryEmail();
    const ctx = { db, env: env(), ports: { email } as never, log: silentLogger };
    await deliverEmail({ enrollmentId: enrollment.id }, ctx);
    await deliverEmail({ enrollmentId: enrollment.id }, ctx); // redelivery
    expect(email.sent).toHaveLength(1);
    const [message] = email.sent as ((typeof email.sent)[number] & {
      headers?: Record<string, string>;
    })[];
    // Same rank, so the newest record's email wins (survivorship).
    expect(message?.to).toBe('l.ortiz@example.com');
    expect(message?.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    const invite = /sign-up\?invite=([A-Za-z0-9_-]{43})/.exec(message?.text ?? '')?.[1];
    if (invite === undefined) throw new Error('no invite link');
    const [stored] = await db
      .select()
      .from(outreachEnrollments)
      .where(eq(outreachEnrollments.id, enrollment.id));
    expect(stored).toMatchObject({ state: 'sent', sendOutcome: 'accepted' });
    expect(stored?.inviteTokenHash).not.toContain(invite);

    // Sign up through the API, then claim, as the expert app does.
    const app = createTestApp(db);
    const browser = new TestBrowser(app);
    const signUp = await browser.mutate('expert', 'auth.signUp', {
      email: 'lena.new-account@example.com',
      password: TEST_PASSWORD,
      fullName: 'Lena Ortiz',
      termsVersion: CURRENT_TERMS_VERSION,
      privacyVersion: CURRENT_PRIVACY_VERSION,
    });
    expect(signUp.status).toBe(200);
    const claim = await browser.mutate<{ linked: boolean }>('expert', 'outreach.claimInvite', {
      token: invite,
    });
    expect(claim.data).toEqual({ linked: true });
    const [linked] = await db.select().from(prospects).where(eq(prospects.id, lena));
    expect(linked).toMatchObject({ status: 'converted', expertUserId: expect.any(String) });
    const [state] = await db
      .select({ state: outreachEnrollments.state })
      .from(outreachEnrollments)
      .where(eq(outreachEnrollments.id, enrollment.id));
    expect(state?.state).toBe('converted');

    // The expert learns nothing about the prospect, and can't read ops routes.
    expect(claim.raw).not.toContain(lena);
    expect((await browser.query('expert', 'outreach.prospects', {})).status).toBe(403);

    // A later send to the converted person is refused.
    const again = await startOutreach(db, {
      actorUserId: ops.id,
      prospectIds: [lena],
      templateKey: 'outreach.first_touch',
      campaign: 'Follow-up',
    });
    expect(again.results[0]?.outcome).toBe('converted');
  });

  it('keeps names and emails out of every outreach event payload', async () => {
    const rows = await db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(
        inArray(sql`split_part(${events.type}, '.', 1)`, [
          'prospect',
          'prospect_source',
          'outreach_enrollment',
        ]),
      );
    expect(rows.length).toBeGreaterThan(10);
    for (const { payload } of rows) {
      const text = JSON.stringify(payload);
      expect(text).not.toMatch(/@|Ortiz|Chen|Lena/);
    }
  });
});

describe('erasure', () => {
  it('scrubs a prospect cluster, keeps the IDs and suppresses the email hash', async () => {
    const root = await rootOfEmail('robert.chen@example.com');
    const app = createTestApp(db);
    const browser = new TestBrowser(app);
    await browser.signIn('ops', ops.email);
    const erased = await browser.mutate('ops', 'outreach.eraseProspect', { prospectId: root });
    expect(erased.data).toEqual({ erased: true });
    const view = await getProspect(db, root);
    expect(view).toMatchObject({ name: 'Erased prospect', email: null, erased: true });
    expect(view?.records.every(({ fullName, email }) => fullName === null && email === null)).toBe(
      true,
    );
    const leftovers = await db
      .select({ id: prospectSourceRecords.id })
      .from(prospectSourceRecords)
      .where(like(prospectSourceRecords.fullNameNorm, '%chen%'));
    expect(leftovers).toEqual([]);
    const suppressed = await db.select().from(contactSuppressions);
    expect(suppressed.filter(({ reason }) => reason === 'erased').length).toBeGreaterThanOrEqual(3);
    const sent = await startOutreach(db, {
      actorUserId: ops.id,
      prospectIds: [root],
      templateKey: 'outreach.first_touch',
      campaign: 'After erasure',
    });
    expect(sent.results[0]?.outcome).toBe('erased');
  });
});
