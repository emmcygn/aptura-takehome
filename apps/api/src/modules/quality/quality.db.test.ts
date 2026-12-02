import {
  assignmentQualityReviews,
  assignmentWorkSamples,
  events as eventRows,
  notes,
  notifications,
  projectAssignments,
  projects,
  readExpertQualityTiers,
  users,
  type Db,
} from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, insertAccount, TestBrowser } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { FakeAssessor } from './assessor.js';
import { DEMO_QUALITY_PROJECT, seedQualityDemo } from './demo.js';
import { runEvalSuite } from './eval.js';
import {
  inviteToProject,
  listRestaff,
  listRoster,
  overrideTier,
  readReview,
  submitReview,
} from './service.js';

const database = useTestDatabase();
const PASSWORD = 'quality-test-password';
let db: Db;
let opsId: string;
let trialsId: string;
let target: ReturnType<typeof createTestApp>;

async function idOf(email: string) {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (row === undefined) throw new Error(`missing ${email}`);
  return row.id;
}

async function assignmentOf(email: string) {
  const expertId = await idOf(email);
  const [row] = await db
    .select({ id: projectAssignments.id })
    .from(projectAssignments)
    .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
    .where(and(eq(projectAssignments.expertId, expertId), eq(projects.name, DEMO_QUALITY_PROJECT)));
  if (row === undefined) throw new Error(`no demo assignment for ${email}`);
  return row.id;
}

beforeAll(async () => {
  db = database.db;
  await seed(db, { password: PASSWORD });
  await seedQualityDemo(db);
  target = createTestApp(db);
  opsId = await idOf('olivia.park@aptura.test');
  const [trials] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.name, 'Oncology trial protocol review'));
  if (trials === undefined) throw new Error('missing trials project');
  trialsId = trials.id;
});

describe('the demo seed', () => {
  it.each([
    ['liora.venn@example.com', 'restaff_priority', []],
    ['tamsin.vale@example.com', 'eligible', []],
    ['bria.lorne@example.com', 'needs_review', []],
    ['niko.arlen@example.com', 'do_not_restaff', ['THIN_INPUT']],
    ['elena.petrova@example.com', 'needs_review', ['JUDGE_HUMAN_CONFLICT']],
    ['dario.quin@example.com', 'do_not_restaff', ['COMPLIANCE']],
    ['hugo.almeida@example.com', 'provisional', ['LOW_N', 'LATE_JOIN_ADJ']],
    ['mirela.stone@example.com', 'provisional', ['LOW_N']],
  ])('gives %s the tier %s', async (email, tier, reasons) => {
    const review = await readReview({ db }, await assignmentOf(email));
    expect(review.tier.tier).toBe(tier);
    expect(review.reasons.map(({ code }) => code)).toEqual(expect.arrayContaining(reasons));
    expect(review.bandLow).toBeLessThanOrEqual(review.composite);
    expect(review.bandHigh).toBeGreaterThanOrEqual(review.composite);
  });

  it('shows all five tiers on the roster', async () => {
    const roster = await listRoster({ db }, {});
    for (const tier of [
      'restaff_priority',
      'eligible',
      'needs_review',
      'do_not_restaff',
      'provisional',
    ] as const) {
      expect(roster.counts?.[tier]).toBeGreaterThan(0);
      // The tier filter runs in SQL and agrees with the counts.
      const only = await listRoster({ db }, { tier, limit: 100 });
      expect(only.rows.every((row) => row.tier.tier === tier)).toBe(true);
      expect(only.total?.count).toBe(roster.counts?.[tier]);
    }
    // Two at a time: every review once, highest score first.
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listRoster({ db }, { limit: 2, cursor });
      seen.push(...page.rows.map((row) => row.assignmentId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBe(roster.total?.count);
  });

  it('is repeat-safe', async () => {
    const before = await db.$count(assignmentWorkSamples);
    await seedQualityDemo(db);
    expect(await db.$count(assignmentWorkSamples)).toBe(before);
    expect(await db.$count(projects, eq(projects.name, DEMO_QUALITY_PROJECT))).toBe(1);
  });

  it('puts the late joiner and the priority expert on similar raw quality', async () => {
    const strong = await readReview({ db }, await assignmentOf('liora.venn@example.com'));
    const late = await readReview({ db }, await assignmentOf('hugo.almeida@example.com'));
    const raw = (review: typeof strong, key: string) =>
      review.dimensions.find((d) => d.key === key)?.observed;
    expect(raw(late, 'gold_accuracy')).toBe(raw(strong, 'gold_accuracy'));
    expect(late.metrics.joinedLate).toBe(true);
    expect(late.bandHigh - late.bandLow).toBeGreaterThan(strong.bandHigh - strong.bandLow);
  });
});

describe('expert-level tiers', () => {
  it('read the newest review, with a compliance breach always do not re-staff', async () => {
    const ids = [await idOf('liora.venn@example.com'), await idOf('dario.quin@example.com')];
    const tiers = await db.transaction((tx) => readExpertQualityTiers(tx, ids));
    expect(tiers.get(ids[0] ?? '')?.tier).toBe('restaff_priority');
    expect(tiers.get(ids[0] ?? '')?.projectName).toBe(DEMO_QUALITY_PROJECT);
    expect(tiers.get(ids[1] ?? '')?.tier).toBe('do_not_restaff');
  });
});

describe('ops review → tier → re-staff list → invite', () => {
  it('moves the expert awaiting review into the re-staff list, and invites once', async () => {
    const mirela = await idOf('mirela.stone@example.com');
    const before = await listRestaff({ db }, trialsId);
    expect(before.rows.map(({ expertId }) => expertId)).not.toContain(mirela);

    const assignmentId = await assignmentOf('mirela.stone@example.com');
    const open = await db
      .select({ id: assignmentWorkSamples.id })
      .from(assignmentWorkSamples)
      .where(
        and(
          eq(assignmentWorkSamples.assignmentId, assignmentId),
          isNull(assignmentWorkSamples.reviewerScore),
        ),
      );
    const result = await submitReview({ db }, opsId, {
      assignmentId,
      scores: open.map(({ id }) => ({ sampleId: id, score: 5 })),
      complianceBreach: false,
    });
    expect(['restaff_priority', 'eligible']).toContain(result.tier.tier);
    const [event] = await db
      .select({ payload: eventRows.payload, expertId: eventRows.expertId })
      .from(eventRows)
      .where(
        and(eq(eventRows.type, 'quality_review.submitted'), eq(eventRows.subjectId, assignmentId)),
      );
    expect(event?.expertId).toBeNull();

    const after = await listRestaff({ db }, trialsId);
    const row = after.rows.find(({ expertId }) => expertId === mirela);
    expect(row?.invited).toBe(false);
    expect(row?.reason).toMatch(/on Clinical evidence review \(Nov\) \(\d\.\d\/5, 14 tasks\)/);

    expect(
      await inviteToProject({ db, env: target.deps.env }, opsId, {
        projectId: trialsId,
        expertId: mirela,
      }),
    ).toEqual({ invited: true, alreadyInvited: false, alreadyContactedAt: null });
    expect(
      await inviteToProject({ db, env: target.deps.env }, opsId, {
        projectId: trialsId,
        expertId: mirela,
      }),
    ).toEqual({ invited: true, alreadyInvited: true, alreadyContactedAt: null });
    const sent = await db
      .select({ data: notifications.data, channel: notifications.channel })
      .from(notifications)
      .where(
        and(
          eq(notifications.recipientUserId, mirela),
          eq(notifications.channel, 'email'),
          eq(notifications.type, 'expert.reactivation'),
        ),
      );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.data).toMatchObject({
      template: 'expert.reactivation',
      vars: { firstName: 'Mirela', pastProjectName: DEMO_QUALITY_PROJECT },
    });
    // Says why in plain words, never the tier name an expert must not see.
    const reasons = (sent[0]?.data as { vars: { fitReasons?: string[] } }).vars.fitReasons ?? [];
    // Compliance C60: neutral facts, no rating claims, no tier name.
    expect(reasons.join(' ')).toContain(`you worked with us on ${DEMO_QUALITY_PROJECT}`);
    expect(reasons.join(' ')).not.toMatch(/Re-staff|Eligible|Provisional|tier|rated|strongest/i);
    expect(
      (await listRestaff({ db }, trialsId)).rows.find((r) => r.expertId === mirela)?.invited,
    ).toBe(true);
  });

  it('never lists or invites a do-not-re-staff expert, or anyone already on the project', async () => {
    const list = await listRestaff({ db }, trialsId);
    const listed = list.rows.map(({ expertId }) => expertId);
    expect(listed).not.toContain(await idOf('niko.arlen@example.com'));
    expect(listed).not.toContain(await idOf('dario.quin@example.com'));
    expect(list.excluded).toBeGreaterThanOrEqual(2);
    expect(list.rows[0]?.tier.tier).toBe('restaff_priority');
    await expect(
      inviteToProject({ db, env: target.deps.env }, opsId, {
        projectId: trialsId,
        expertId: await idOf('niko.arlen@example.com'),
      }),
    ).rejects.toMatchObject({ reason: 'not_restaffable' });
  });
});

describe('override', () => {
  it('changes the tier in force, is logged, and can be cleared', async () => {
    const assignmentId = await assignmentOf('tamsin.vale@example.com');
    const result = await overrideTier({ db }, opsId, {
      assignmentId,
      tier: 'needs_review',
      reason: 'Client asked for a second look at two late hand-ins.',
    });
    expect(result.tier.tier).toBe('needs_review');
    expect((await readReview({ db }, assignmentId)).override?.tier.tier).toBe('needs_review');
    const logged = await db
      .select({ payload: eventRows.payload })
      .from(eventRows)
      .where(
        and(eq(eventRows.type, 'quality_review.overridden'), eq(eventRows.subjectId, assignmentId)),
      );
    expect(logged.map(({ payload }) => payload)).toEqual([
      { tier: 'needs_review', computedTier: 'eligible' },
    ]);
    await overrideTier({ db }, opsId, { assignmentId, tier: null, reason: null });
    expect((await readReview({ db }, assignmentId)).tier.tier).toBe('eligible');
  });

  it('cannot lift a compliance breach', async () => {
    await expect(
      overrideTier({ db }, opsId, {
        assignmentId: await assignmentOf('dario.quin@example.com'),
        tier: 'eligible',
        reason: 'Trying to lift the compliance breach.',
      }),
    ).rejects.toMatchObject({ reason: 'compliance_breach' });
  });

  // Compliance C5: a breach is never one click. It needs a reason code and a note.
  it('refuses a new compliance breach without a reason and a note', async () => {
    const assignmentId = await assignmentOf('tamsin.vale@example.com');
    for (const breach of [
      undefined,
      { reason: 'shared_client_material' as const, note: 'too short' },
    ]) {
      await expect(
        submitReview({ db }, opsId, { assignmentId, scores: [], complianceBreach: true, breach }),
      ).rejects.toMatchObject({ reason: 'breach_reason_required' });
    }
    const [row] = await db
      .select({ breach: assignmentQualityReviews.complianceBreach })
      .from(assignmentQualityReviews)
      .where(eq(assignmentQualityReviews.assignmentId, assignmentId));
    expect(row?.breach).not.toBe(true);
    // Through the API the reason must be one of the codes.
    const browser = new TestBrowser(target);
    await browser.signIn('ops', 'olivia.park@aptura.test', PASSWORD);
    const bad = await browser.mutate('ops', 'quality.submitReview', {
      assignmentId,
      scores: [],
      complianceBreach: true,
      breach: { reason: 'looked_wrong', note: 'Shared the client deck on LinkedIn.' },
    });
    expect(bad.status).toBe(400);
  });

  it('turns a review into do not re-staff when ops records a compliance breach', async () => {
    const assignmentId = await assignmentOf('tamsin.vale@example.com');
    const expertId = await idOf('tamsin.vale@example.com');
    const result = await submitReview({ db }, opsId, {
      assignmentId,
      scores: [],
      complianceBreach: true,
      breach: { reason: 'shared_client_material', note: 'Shared the client deck on LinkedIn.' },
    });
    expect(result.tier.tier).toBe('do_not_restaff');
    const [row] = await db
      .select({ breach: assignmentQualityReviews.complianceBreach })
      .from(assignmentQualityReviews)
      .where(eq(assignmentQualityReviews.assignmentId, assignmentId));
    expect(row?.breach).toBe(true);
    // The note is on the expert's record; the event carries only the code.
    const saved = await db
      .select({ body: notes.body, author: notes.authorUserId })
      .from(notes)
      .where(eq(notes.expertId, expertId));
    expect(saved).toContainEqual({
      body: 'Compliance breach (shared client material): Shared the client deck on LinkedIn.',
      author: opsId,
    });
    const [event] = await db
      .select({ payload: eventRows.payload })
      .from(eventRows)
      .where(
        and(eq(eventRows.subjectId, assignmentId), eq(eventRows.type, 'quality_review.submitted')),
      )
      .orderBy(desc(eventRows.occurredAt))
      .limit(1);
    expect(event?.payload).toMatchObject({
      complianceBreach: true,
      breachReason: 'shared_client_material',
    });
    expect(JSON.stringify(event?.payload)).not.toMatch(/LinkedIn/);
    // Saving the review again keeps the breach without asking twice.
    await expect(
      submitReview({ db }, opsId, { assignmentId, scores: [], complianceBreach: true }),
    ).resolves.toMatchObject({ tier: { tier: 'do_not_restaff' } });
  });
});

describe('eval suite', () => {
  // Compliance C9: κ ≥ 0.6 on 17 labels is provisional, not trusted.
  it('calls the fake judge provisional on the made-up samples and shows the disagreements', async () => {
    const result = await runEvalSuite(new FakeAssessor());
    expect(result.labels).toBe(17);
    expect(result.kappa).toBeGreaterThanOrEqual(0.6);
    expect(result.trusted).toBe(false);
    expect(result.provisional).toBe(true);
    expect(result.badge).toBe('Provisional (17 of 200 labels)');
    expect(result.enoughLabels).toBe(false);
    expect(result.rows.some(({ agree }) => !agree)).toBe(true);
  });
});

describe('privacy', () => {
  it('never lets an expert read a tier, a score or an ops note', async () => {
    const browser = new TestBrowser(target);
    expect((await browser.signIn('expert', 'liora.venn@example.com', PASSWORD)).status).toBe(200);
    const assignmentId = await assignmentOf('liora.venn@example.com');
    const expertId = await idOf('liora.venn@example.com');
    for (const [path, input] of [
      ['quality.roster', {}],
      ['quality.review', { assignmentId }],
      ['quality.expert', { expertId }],
      ['quality.restaff', { projectId: trialsId }],
      ['quality.evalSuite', undefined],
    ] as const) {
      const result = await browser.query('expert', path, input);
      expect([401, 403]).toContain(result.status);
      expect(result.raw).not.toMatch(/restaff_priority|Re-staff priority|composite/);
    }
    const write = await browser.mutate('expert', 'quality.override', {
      assignmentId,
      tier: 'restaff_priority',
      reason: 'An expert trying to set their own tier.',
    });
    expect([401, 403]).toContain(write.status);
  });

  it('keeps quality events off the expert’s timeline and out of payload text', async () => {
    const rows = await db
      .select({ expertId: eventRows.expertId, payload: eventRows.payload })
      .from(eventRows)
      .where(
        inArray(eventRows.type, [
          'quality_review.submitted',
          'quality_review.overridden',
          'expert.restaff_invited',
        ]),
      );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.expertId).toBeNull();
      expect(JSON.stringify(row.payload)).not.toMatch(/@|reason|Client asked/);
    }
  });

  it('lets ops read the roster over HTTP', async () => {
    const ops = await insertAccount(db, 'ops');
    const browser = new TestBrowser(target);
    expect((await browser.signIn('ops', ops.email)).status).toBe(200);
    const result = await browser.query<{ rows: unknown[] }>('ops', 'quality.roster', {});
    expect(result.status).toBe(200);
  });
});
