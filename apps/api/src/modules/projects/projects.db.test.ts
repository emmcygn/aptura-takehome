import { expertAvailability } from '@aptura/db';
import {
  assignmentQualityReviews,
  events,
  expertProfiles,
  identityVerifications,
  jobs,
  newId,
  notifications,
  projectAssignments,
  projectInvitations,
  projects,
} from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { insertAccount, TestBrowser } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { insertProject, signInOps } from '../../testing/jobs.js';
import { addDemoProject } from './demo.js';
import { listProjects, readProject } from './service.js';

const database = useTestDatabase();

const input = (overrides: Record<string, unknown> = {}) => ({
  name: 'Oncology protocol review',
  clientName: 'Meridian Health',
  description: 'Review phase II protocols.',
  requiredSkills: ['Clinical Trials'],
  requiredDomains: ['healthcare'],
  headcountTarget: 4,
  startsOn: '2027-01-10',
  endsOn: '2027-03-10',
  ...overrides,
});

const pay = { rateMinor: 9000, currency: 'GBP', rateUnit: 'hour' as const };

async function setup() {
  const { db } = database;
  const session = await signInOps(db);
  const expert = await insertAccount(db, 'expert');
  const browser = new TestBrowser(session.app);
  expect((await browser.signIn('expert', expert.email)).status).toBe(200);
  return { db, ...session, expert, expertBrowser: browser };
}

const invite = (
  ops: Awaited<ReturnType<typeof setup>>,
  projectId: string,
  expertIds: string[],
  idempotencyKey = newId(),
) =>
  ops.browser.mutate<{ outcomes: { expertId: string; result: string }[] }>(
    'ops',
    'projects.invite',
    {
      projectId,
      expertIds,
      pay,
      message: null,
      idempotencyKey,
    },
  );

const invitationsFor = (projectId: string) =>
  database.db.select().from(projectInvitations).where(eq(projectInvitations.projectId, projectId));

/** An invitation that ran out of time. The database freezes the date, so it is saved that way. */
async function insertLapsed(projectId: string, expertId: string, createdBy: string) {
  const id = newId();
  await database.db.insert(projectInvitations).values({
    id,
    projectId,
    expertId,
    ...pay,
    createdBy,
    createdAt: new Date(Date.now() - 30 * 86_400_000),
    expiresAt: new Date(Date.now() - 86_400_000),
  });
  return id;
}

const emailsTo = (userId: string, template: string) =>
  database.db
    .select()
    .from(notifications)
    .where(and(eq(notifications.recipientUserId, userId), eq(notifications.type, template)));

describe('creating projects', () => {
  it('saves a project with standard skills and records who made it', async () => {
    const ops = await setup();
    const made = await ops.browser.mutate<{ projectId: string }>('ops', 'projects.create', {
      input: input(),
      status: 'draft',
    });
    expect(made.error, JSON.stringify(made.error)).toBeUndefined();
    const [saved] = await database.db
      .select()
      .from(projects)
      .where(eq(projects.id, made.data!.projectId));
    expect(saved).toMatchObject({
      name: 'Oncology protocol review',
      clientName: 'Meridian Health',
      status: 'draft',
      requiredSkills: ['clinical trials'],
      requiredDomains: ['healthcare'],
      createdBy: ops.ops.id,
    });
    const recorded = await database.db
      .select({ type: events.type })
      .from(events)
      .where(eq(events.subjectId, saved!.id));
    expect(recorded.map((row) => row.type)).toEqual(['project.created']);
  });

  it('refuses a skill that is not in the taxonomy and dates out of order', async () => {
    const ops = await setup();
    const unknown = await ops.browser.mutate('ops', 'projects.create', {
      input: input({ requiredSkills: ['basket weaving'] }),
      status: 'draft',
    });
    expect(unknown.error).toBeDefined();
    const backwards = await ops.browser.mutate('ops', 'projects.create', {
      input: input({ startsOn: '2027-05-01', endsOn: '2027-04-01' }),
      status: 'draft',
    });
    expect(backwards.error).toBeDefined();
    expect(
      await database.db.select().from(projects).where(eq(projects.createdBy, ops.ops.id)),
    ).toHaveLength(0);
  });

  it('is for ops only', async () => {
    const ops = await setup();
    const refused = await ops.expertBrowser.mutate('expert', 'projects.create', {
      input: input(),
      status: 'draft',
    });
    expect(refused.error).toBeDefined();
    expect(
      await database.db.select().from(projects).where(eq(projects.createdBy, ops.ops.id)),
    ).toHaveLength(0);
  });

  it('moves through draft, active and completed, and refuses a jump', async () => {
    const ops = await setup();
    const { projectId } = (
      await ops.browser.mutate<{ projectId: string }>('ops', 'projects.create', {
        input: input(),
        status: 'draft',
      })
    ).data!;
    const set = (status: string) =>
      ops.browser.mutate('ops', 'projects.setStatus', { projectId, status });
    expect((await set('completed')).error).toBeDefined();
    expect((await set('active')).error).toBeUndefined();
    expect((await set('completed')).error).toBeUndefined();
    const read = await ops.browser.query<{ project: { status: string } }>(
      'ops',
      'projects.opsGet',
      {
        projectId,
      },
    );
    expect(read.data?.project.status).toBe('completed');
  });

  it('edits a project and attaches jobs to it', async () => {
    const ops = await setup();
    const { projectId } = (
      await ops.browser.mutate<{ projectId: string }>('ops', 'projects.create', {
        input: input(),
        status: 'active',
      })
    ).data!;
    expect(
      (
        await ops.browser.mutate('ops', 'projects.update', {
          projectId,
          input: input({ name: 'Renamed', requiredSkills: [] }),
        })
      ).error,
    ).toBeUndefined();
    const job = await ops.browser.mutate<{ jobId: string }>('ops', 'jobs.create', {
      title: 'Reviewer',
      description: 'Review protocols.',
      projectId,
      requirements: ['A requirement'],
      skills: [],
      domains: [],
      pay: null,
      assessmentIds: [],
      estimates: { cv: 3, details: 5, identity: 5, contract: 10 },
    });
    expect(job.error, JSON.stringify(job.error)).toBeUndefined();
    const read = await ops.browser.query<{
      project: { name: string };
      jobs: { id: string }[];
    }>('ops', 'projects.opsGet', { projectId });
    expect(read.data?.project.name).toBe('Renamed');
    expect(read.data?.jobs.map((row) => row.id)).toEqual([job.data!.jobId]);
    expect(read.data?.jobs[0]).toMatchObject({ rateMinMinor: null, rateCurrency: null });
  });

  it("returns each job's advertised pay so Bring back can start from it", async () => {
    const ops = await setup();
    const projectId = await insertProject(ops.db, ops.ops.id, 'active');
    const job = await ops.browser.mutate<{ jobId: string }>('ops', 'jobs.create', {
      title: 'Reviewer',
      description: 'Review protocols.',
      projectId,
      requirements: ['A requirement'],
      skills: [],
      domains: [],
      pay: null,
      assessmentIds: [],
      estimates: { cv: 3, details: 5, identity: 5, contract: 10 },
    });
    expect(job.error, JSON.stringify(job.error)).toBeUndefined();
    await ops.db
      .update(jobs)
      .set({ rateMinMinor: 8000, rateMaxMinor: 12000, rateCurrency: 'USD', rateUnit: 'hour' })
      .where(eq(jobs.id, job.data!.jobId));
    const read = await ops.browser.query<{ jobs: Record<string, unknown>[] }>(
      'ops',
      'projects.opsGet',
      { projectId },
    );
    expect(read.data?.jobs).toEqual([
      expect.objectContaining({
        rateMinMinor: 8000,
        rateMaxMinor: 12000,
        rateCurrency: 'USD',
        rateUnit: 'hour',
      }),
    ]);
  });
});

describe('inviting experts', () => {
  async function activeProject(ops: Awaited<ReturnType<typeof setup>>) {
    return insertProject(ops.db, ops.ops.id, 'active');
  }

  it('records one invitation, queues one email and opens a link in the expert app', async () => {
    const ops = await setup();
    const projectId = await activeProject(ops);
    const sent = await invite(ops, projectId, [ops.expert.id]);
    expect(sent.data?.outcomes.map((row) => row.result)).toEqual(['sent']);
    const rows = await invitationsFor(projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ expertId: ops.expert.id, status: 'pending', rateMinor: 9000 });
    const queued = await emailsTo(ops.expert.id, 'project.invited');
    expect(queued).toHaveLength(1);
    const vars = (queued[0]?.data as { vars: { inviteUrl: string } }).vars;
    expect(vars.inviteUrl).toContain(`/projects?invitation=${rows[0]!.id}`);
  });

  it("describes the role in the invite from the project's fields, and thanks a returning expert", async () => {
    const ops = await setup();
    const past = await insertProject(ops.db, ops.ops.id, 'completed');
    await ops.db
      .update(projects)
      .set({ name: 'Clinical evidence review' })
      .where(eq(projects.id, past));
    await ops.db.insert(projectAssignments).values({
      projectId: past,
      expertId: ops.expert.id,
      status: 'completed',
      assignedBy: ops.ops.id,
      assignedAt: new Date(Date.now() - 90 * 86_400_000),
      // Ended just now, so the Bring back tests later in this file don't list them as away.
      endedAt: new Date(),
    });
    const projectId = await activeProject(ops);
    await ops.db
      .update(projects)
      .set({
        description: 'Review phase II protocols.',
        requiredDomains: ['oncology'],
        startsOn: '2027-01-10',
        endsOn: null,
      })
      .where(eq(projects.id, projectId));
    expect((await invite(ops, projectId, [ops.expert.id])).error).toBeUndefined();
    const [email] = await emailsTo(ops.expert.id, 'project.invited');
    const vars = (email?.data as { vars: Record<string, unknown> }).vars;
    expect(vars).toMatchObject({
      roleSummary: 'Review phase II protocols.',
      domains: ['oncology'],
      startsOn: '2027-01-10',
      pastProjectName: 'Clinical evidence review',
    });
    // Missing values are left out, so the email drops their lines.
    expect(vars).not.toHaveProperty('endsOn');
    expect(vars).not.toHaveProperty('hoursPerWeek');
  });

  it('never sends the same invite twice, even when the click is repeated', async () => {
    const ops = await setup();
    const projectId = await activeProject(ops);
    const key = newId();
    await invite(ops, projectId, [ops.expert.id], key);
    const again = await invite(ops, projectId, [ops.expert.id], key);
    expect(again.data?.outcomes.map((row) => row.result)).toEqual(['already_sent']);
    // A new click while the first is still pending does not send either.
    const other = await invite(ops, projectId, [ops.expert.id]);
    expect(other.data?.outcomes.map((row) => row.result)).toEqual(['already_invited']);
    expect(await invitationsFor(projectId)).toHaveLength(1);
    expect(await emailsTo(ops.expert.id, 'project.invited')).toHaveLength(1);
  });

  it('skips paused experts and refuses projects that are not active', async () => {
    const ops = await setup();
    const projectId = await activeProject(ops);
    await database.db
      .update(expertProfiles)
      .set({ poolStatus: 'paused' })
      .where(eq(expertProfiles.userId, ops.expert.id));
    const skipped = await invite(ops, projectId, [ops.expert.id]);
    expect(skipped.data?.outcomes.map((row) => row.result)).toEqual(['not_eligible']);
    const draft = await insertProject(ops.db, ops.ops.id, 'draft');
    expect((await invite(ops, draft, [ops.expert.id])).error).toBeDefined();
    expect(await invitationsFor(projectId)).toHaveLength(0);
  });

  it('lets an expired invitation be replaced', async () => {
    const ops = await setup();
    const projectId = await activeProject(ops);
    await insertLapsed(projectId, ops.expert.id, ops.ops.id);
    const again = await invite(ops, projectId, [ops.expert.id]);
    expect(again.data?.outcomes.map((row) => row.result)).toEqual(['sent']);
    expect(await emailsTo(ops.expert.id, 'project.invited')).toHaveLength(1);
  });
});

describe('answering an invitation', () => {
  async function invited() {
    const ops = await setup();
    const projectId = await insertProject(ops.db, ops.ops.id, 'active');
    await database.db.insert(jobs).values({
      projectId,
      title: 'Reviewer',
      description: 'Review.',
      status: 'published',
      publishedAt: new Date(),
      createdBy: ops.ops.id,
    });
    await invite(ops, projectId, [ops.expert.id]);
    const [row] = await invitationsFor(projectId);
    return { ...ops, projectId, invitationId: row!.id };
  }

  it('accepts, and hands back the project jobs to apply to', async () => {
    const t = await invited();
    const mine = await t.expertBrowser.query<{ invitations: { id: string; jobs: unknown[] }[] }>(
      'expert',
      'projects.myInvitations',
    );
    expect(mine.data?.invitations).toHaveLength(1);
    expect(mine.data?.invitations[0]?.jobs).toHaveLength(1);
    const accepted = await t.expertBrowser.mutate<{ status: string; jobs: unknown[] }>(
      'expert',
      'projects.respond',
      { invitationId: t.invitationId, response: 'accept' },
    );
    expect(accepted.error, JSON.stringify(accepted.error)).toBeUndefined();
    expect(accepted.data).toMatchObject({ status: 'accepted' });
    expect(accepted.data?.jobs).toHaveLength(1);
    const [row] = await invitationsFor(t.projectId);
    expect(row?.status).toBe('accepted');
    expect(row?.respondedAt).not.toBeNull();
    // Answering again with the same answer changes nothing.
    const again = await t.expertBrowser.mutate<{ status: string }>('expert', 'projects.respond', {
      invitationId: t.invitationId,
      response: 'accept',
    });
    expect(again.data?.status).toBe('accepted');
  });

  it('records a decline and then refuses to accept', async () => {
    const t = await invited();
    const declined = await t.expertBrowser.mutate<{ status: string }>(
      'expert',
      'projects.respond',
      {
        invitationId: t.invitationId,
        response: 'decline',
      },
    );
    expect(declined.data?.status).toBe('declined');
    const late = await t.expertBrowser.mutate<{ status: string }>('expert', 'projects.respond', {
      invitationId: t.invitationId,
      response: 'accept',
    });
    expect(late.data?.status).toBe('unavailable');
    const recorded = await database.db
      .select({ type: events.type })
      .from(events)
      .where(eq(events.subjectId, t.invitationId));
    expect(recorded.map((row) => row.type).sort()).toEqual([
      'project_invitation.declined',
      'project_invitation.sent',
    ]);
  });

  it('cannot accept after it expires', async () => {
    const t = await invited();
    await database.db.delete(projectInvitations).where(eq(projectInvitations.id, t.invitationId));
    const lapsedId = await insertLapsed(t.projectId, t.expert.id, t.ops.id);
    const mine = await t.expertBrowser.query<{ invitations: { status: string }[] }>(
      'expert',
      'projects.myInvitations',
    );
    expect(mine.data?.invitations[0]?.status).toBe('expired');
    const late = await t.expertBrowser.mutate<{ status: string }>('expert', 'projects.respond', {
      invitationId: lapsedId,
      response: 'accept',
    });
    expect(late.data?.status).toBe('expired');
    const [row] = await invitationsFor(t.projectId);
    expect(row?.status).toBe('expired');
  });

  it('records the first open once', async () => {
    const t = await invited();
    const open = () =>
      t.expertBrowser.mutate<{ recorded: boolean }>('expert', 'projects.openInvitation', {
        invitationId: t.invitationId,
      });
    expect((await open()).data?.recorded).toBe(true);
    expect((await open()).data?.recorded).toBe(false);
  });
});

describe('privacy', () => {
  it('shows an expert only their own invitations and lets nobody answer for someone else', async () => {
    const ops = await setup();
    const projectId = await insertProject(ops.db, ops.ops.id, 'active');
    const other = await insertAccount(ops.db, 'expert');
    const otherBrowser = new TestBrowser(ops.app);
    await otherBrowser.signIn('expert', other.email);
    await invite(ops, projectId, [ops.expert.id, other.id]);
    const rows = await invitationsFor(projectId);
    const theirs = rows.find((row) => row.expertId === other.id)!;

    const mine = await ops.expertBrowser.query<{ invitations: { id: string }[] }>(
      'expert',
      'projects.myInvitations',
    );
    expect(mine.data?.invitations).toHaveLength(1);
    expect(mine.data?.invitations.map((row) => row.id)).not.toContain(theirs.id);

    const answer = await ops.expertBrowser.mutate('expert', 'projects.respond', {
      invitationId: theirs.id,
      response: 'accept',
    });
    expect(answer.error?.data.reason).toBe('not_found');
    const open = await ops.expertBrowser.mutate('expert', 'projects.openInvitation', {
      invitationId: theirs.id,
    });
    expect(open.error?.data.reason).toBe('not_found');
    const [untouched] = await database.db
      .select()
      .from(projectInvitations)
      .where(eq(projectInvitations.id, theirs.id));
    expect(untouched?.status).toBe('pending');
  });

  it('keeps ops-only reads away from experts and from another account page', async () => {
    const ops = await setup();
    expect((await ops.expertBrowser.query('expert', 'projects.opsList')).error).toBeDefined();
    expect(
      (await ops.expertBrowser.query('expert', 'projects.dormant', { inactiveDays: 30 })).error,
    ).toBeDefined();
    const wrongPage = await ops.expertBrowser.query('expert', 'projects.myInvitations', undefined, {
      'x-aptura-account': newId(),
    });
    expect(wrongPage.error).toBeDefined();
  });
});

describe('bringing experts back', () => {
  async function stint(
    ops: Awaited<ReturnType<typeof setup>>,
    expertId: string,
    projectId: string,
    options: { status?: 'completed' | 'active' | 'removed'; endedDaysAgo?: number } = {},
  ) {
    const status = options.status ?? 'completed';
    await database.db.insert(projectAssignments).values({
      projectId,
      expertId,
      status,
      assignedBy: ops.ops.id,
      assignedAt: new Date(Date.now() - 120 * 86_400_000),
      endedAt:
        status === 'active'
          ? null
          : new Date(Date.now() - (options.endedDaysAgo ?? 60) * 86_400_000),
      removalReason: status === 'removed' ? 'performance' : null,
    });
  }

  it('lists people who finished work and have been away, and nobody else', async () => {
    const ops = await setup();
    const past = await insertProject(ops.db, ops.ops.id, 'completed');
    const away = ops.expert;
    const busy = await insertAccount(ops.db, 'expert');
    const recent = await insertAccount(ops.db, 'expert');
    const removed = await insertAccount(ops.db, 'expert');
    await stint(ops, away.id, past);
    await stint(ops, busy.id, past, { status: 'active' });
    await stint(ops, recent.id, past, { endedDaysAgo: 3 });
    await stint(ops, removed.id, past, { status: 'removed' });
    const list = await ops.browser.query<{ experts: { expertId: string; tier: string | null }[] }>(
      'ops',
      'projects.dormant',
      { inactiveDays: 30 },
    );
    expect(list.error, JSON.stringify(list.error)).toBeUndefined();
    expect(list.data?.experts.map((row) => row.expertId)).toEqual([away.id]);
    expect(list.data?.experts[0]?.tier).toBeNull();
    expect(list.data?.experts[0]).toHaveProperty('qualityReviewId', null);
    const shorter = await ops.browser.query<{ experts: { expertId: string }[] }>(
      'ops',
      'projects.dormant',
      { inactiveDays: 1 },
    );
    expect(shorter.data?.experts.map((row) => row.expertId).sort()).toEqual(
      [away.id, recent.id].sort(),
    );
  });

  it('leaves out an expert who set "not available right now", and shows availability', async () => {
    const ops = await setup();
    const past = await insertProject(ops.db, ops.ops.id, 'completed');
    const away = await insertAccount(ops.db, 'expert');
    await stint(ops, ops.expert.id, past);
    await stint(ops, away.id, past);
    await ops.db
      .insert(expertAvailability)
      .values({ expertId: away.id, unavailable: true, returnsOn: '2099-01-01' });
    const list = await ops.browser.query<{
      experts: { expertId: string; availability: { status: string } }[];
    }>('ops', 'projects.dormant', { inactiveDays: 30 });
    expect(list.error, JSON.stringify(list.error)).toBeUndefined();
    const ids = list.data?.experts.map(({ expertId }) => expertId) ?? [];
    expect(ids).toContain(ops.expert.id);
    expect(ids).not.toContain(away.id);
    expect(list.data?.experts.find(({ expertId }) => expertId === ops.expert.id)).toMatchObject({
      availability: { status: 'available' },
    });
  });

  it("shows each person's quality tier from W4 and leaves out do-not-re-staff", async () => {
    const ops = await setup();
    const past = await insertProject(ops.db, ops.ops.id, 'completed');
    const flagged = await insertAccount(ops.db, 'expert');
    await stint(ops, ops.expert.id, past);
    await stint(ops, flagged.id, past);
    const assignments = await ops.db
      .select({ id: projectAssignments.id, expertId: projectAssignments.expertId })
      .from(projectAssignments)
      .where(eq(projectAssignments.projectId, past));
    const review = (assignmentId: string, complianceBreach: boolean) => ({
      assignmentId,
      metrics: {},
      dimensionScores: {},
      composite: 80,
      bandLow: 70,
      bandHigh: 90,
      tier: complianceBreach ? ('do_not_restaff' as const) : ('restaff_priority' as const),
      rubricVersion: 'quality-v1',
      complianceBreach,
    });
    await ops.db
      .insert(assignmentQualityReviews)
      .values(assignments.map(({ id, expertId }) => review(id, expertId === flagged.id)));
    const list = await ops.browser.query<{ experts: { expertId: string; tier: string | null }[] }>(
      'ops',
      'projects.dormant',
      { inactiveDays: 30 },
    );
    expect(list.error, JSON.stringify(list.error)).toBeUndefined();
    // Earlier tests in this file leave other dormant experts behind; look at these two only.
    const ours = list.data?.experts.filter(({ expertId }) =>
      [ops.expert.id, flagged.id].includes(expertId),
    );
    const reviewed = assignments.find(({ expertId }) => expertId === ops.expert.id)?.id;
    expect(ours).toEqual([
      expect.objectContaining({
        expertId: ops.expert.id,
        tier: 'restaff_priority',
        // Bring back links the tier badge to this review.
        qualityReviewId: reviewed,
      }),
    ]);
    expect(list.data?.experts[0]?.expertId).toBe(ops.expert.id);
  });

  it('brings people back from chosen past projects, and narrows by keyword', async () => {
    const ops = await setup();
    const trial = await insertProject(ops.db, ops.ops.id, 'completed');
    const audit = await insertProject(ops.db, ops.ops.id, 'completed');
    await ops.db
      .update(projects)
      .set({ name: 'Cardiology evidence audit' })
      .where(eq(projects.id, audit));
    const oncologist = ops.expert;
    const lawyer = await insertAccount(ops.db, 'expert');
    const cardiologist = await insertAccount(ops.db, 'expert');
    await ops.db
      .update(expertProfiles)
      .set({ skills: ['oncology'], domains: ['healthcare'] })
      .where(eq(expertProfiles.userId, oncologist.id));
    await ops.db
      .update(expertProfiles)
      .set({ skills: ['contract law'], domains: ['legal'] })
      .where(eq(expertProfiles.userId, lawyer.id));
    await stint(ops, oncologist.id, trial);
    await stint(ops, lawyer.id, trial);
    await stint(ops, cardiologist.id, audit);
    const ids = async (filters: Record<string, unknown>) => {
      const list = await ops.browser.query<{ experts: { expertId: string }[] }>(
        'ops',
        'projects.dormant',
        { inactiveDays: 30, ...filters },
      );
      expect(list.error, JSON.stringify(list.error)).toBeUndefined();
      return (list.data?.experts ?? []).map((row) => row.expertId).sort();
    };
    expect(await ids({ fromProjectIds: [trial] })).toEqual([oncologist.id, lawyer.id].sort());
    expect(await ids({ fromProjectIds: [trial, audit] })).toEqual(
      [oncologist.id, lawyer.id, cardiologist.id].sort(),
    );
    // A skill, a field (domain), and a past project's name all match, case-insensitively.
    expect(await ids({ fromProjectIds: [trial, audit], keyword: 'ONCO' })).toEqual([oncologist.id]);
    expect(await ids({ fromProjectIds: [trial, audit], keyword: 'legal' })).toEqual([lawyer.id]);
    expect(await ids({ fromProjectIds: [trial, audit], keyword: 'cardiology' })).toEqual([
      cardiologist.id,
    ]);
    // Wildcards are typed text, not patterns.
    expect(await ids({ fromProjectIds: [trial, audit], keyword: '%' })).toEqual([]);
  });

  it('filters to experts with an approved, unexpired identity check', async () => {
    const ops = await setup();
    const past = await insertProject(ops.db, ops.ops.id, 'completed');
    const verified = ops.expert;
    const expired = await insertAccount(ops.db, 'expert');
    const none = await insertAccount(ops.db, 'expert');
    for (const person of [verified, expired, none]) await stint(ops, person.id, past);
    const check = (expertId: string, expiresInDays: number) =>
      ops.db.insert(identityVerifications).values({
        expertId,
        provider: 'fake',
        providerReference: newId(),
        status: 'approved',
        completedAt: new Date(Date.now() - 10 * 86_400_000),
        expiresAt: new Date(Date.now() + expiresInDays * 86_400_000),
      });
    await check(verified.id, 700);
    await check(expired.id, -1);
    const ask = async (filters: Record<string, unknown>) => {
      const list = await ops.browser.query<{
        experts: { expertId: string; idVerified: boolean; idProvider: string | null }[];
      }>('ops', 'projects.dormant', { inactiveDays: 30, fromProjectIds: [past], ...filters });
      expect(list.error, JSON.stringify(list.error)).toBeUndefined();
      return list.data?.experts ?? [];
    };
    expect((await ask({ identityVerified: true })).map((row) => row.expertId)).toEqual([
      verified.id,
    ]);
    const all = await ask({});
    // Compliance C32: the provider comes with a valid check only.
    expect(all.map((row) => [row.expertId, row.idVerified, row.idProvider]).sort()).toEqual(
      [
        [verified.id, true, 'fake'],
        [expired.id, false, null],
        [none.id, false, null],
      ].sort(),
    );
  });

  it('keeps the 7-day outreach rule when bringing people back in bulk', async () => {
    const ops = await setup();
    const past = await insertProject(ops.db, ops.ops.id, 'completed');
    const next = await insertProject(ops.db, ops.ops.id, 'active');
    const second = await insertAccount(ops.db, 'expert');
    await stint(ops, ops.expert.id, past);
    await stint(ops, second.id, past);
    const send = (expertIds: string[]) =>
      ops.browser.mutate<{ outcomes: { expertId: string; result: string }[] }>(
        'ops',
        'projects.reactivate',
        { projectId: next, expertIds, pay, inactiveDays: 30, idempotencyKey: newId() },
      );
    expect((await send([ops.expert.id])).data?.outcomes).toEqual([
      expect.objectContaining({ expertId: ops.expert.id, result: 'sent' }),
    ]);
    // A new click (new key) the same week: the first person is skipped, the second is sent.
    const results = Object.fromEntries(
      ((await send([ops.expert.id, second.id])).data?.outcomes ?? []).map((row) => [
        row.expertId,
        row.result,
      ]),
    );
    expect(results[second.id]).toBe('sent');
    expect(results[ops.expert.id]).not.toBe('sent');
    expect(await emailsTo(ops.expert.id, 'expert.reactivation')).toHaveLength(1);
  });

  it('sends the reactivation email once and tracks it', async () => {
    const ops = await setup();
    const past = await insertProject(ops.db, ops.ops.id, 'completed');
    const next = await insertProject(ops.db, ops.ops.id, 'active');
    await stint(ops, ops.expert.id, past);
    const stranger = await insertAccount(ops.db, 'expert');
    const key = newId();
    const call = () =>
      ops.browser.mutate<{ outcomes: { expertId: string; result: string }[] }>(
        'ops',
        'projects.reactivate',
        {
          projectId: next,
          expertIds: [ops.expert.id, stranger.id],
          pay,
          inactiveDays: 30,
          idempotencyKey: key,
        },
      );
    const first = await call();
    expect(first.error, JSON.stringify(first.error)).toBeUndefined();
    const results = Object.fromEntries(
      first.data!.outcomes.map((row) => [row.expertId, row.result]),
    );
    expect(results).toEqual({ [ops.expert.id]: 'sent', [stranger.id]: 'not_eligible' });
    expect(
      (await call()).data?.outcomes.find((row) => row.expertId === ops.expert.id)?.result,
    ).toBe('already_sent');
    expect(await emailsTo(ops.expert.id, 'expert.reactivation')).toHaveLength(1);
    expect(await emailsTo(stranger.id, 'expert.reactivation')).toHaveLength(0);

    const [invitation] = await invitationsFor(next);
    await ops.expertBrowser.mutate('expert', 'projects.openInvitation', {
      invitationId: invitation!.id,
    });
    await ops.expertBrowser.mutate('expert', 'projects.respond', {
      invitationId: invitation!.id,
      response: 'accept',
    });
    const report = await ops.browser.query<{
      sent: number;
      opened: number;
      accepted: number;
      reApplied: number;
    }>('ops', 'projects.reactivationReport', { projectId: next });
    expect(report.data).toMatchObject({ sent: 1, opened: 1, accepted: 1, reApplied: 0 });
  });
});

describe('the made-up project', () => {
  it('adds one draft project with a made-up client, and only once', async () => {
    await signInOps(database.db);
    await addDemoProject(database.db);
    await addDemoProject(database.db);
    const rows = await database.db
      .select()
      .from(projects)
      .where(eq(projects.name, 'Medical device safety review'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'draft', clientName: 'Brightwater Medical' });
  });
});

// Swarm M7: the list showed 0 jobs and 0 / 5 staffed while the project page showed 2 and 1.
it('counts jobs and staffed people on the list exactly as the project page does', async () => {
  const { seed } = await import('@aptura/db/seed');
  await seed(database.db, { password: 'projects list test' });
  const { projects } = await listProjects(database.db);
  expect(projects.some(({ jobCount }) => jobCount > 0)).toBe(true);
  for (const row of projects) {
    const page = await readProject(database.db, row.id);
    expect({ id: row.id, jobs: row.jobCount, active: row.activeCount }).toEqual({
      id: row.id,
      jobs: page.jobs.length,
      active: page.activeCount,
    });
  }
});
