import {
  assignmentQualityReviews,
  newId,
  notifications,
  projectAssignments,
  projectInvitations,
} from '@aptura/db';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { insertAccount } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { insertProject, signInOps } from '../../testing/jobs.js';
import { saveContactPreferences } from './contact-preferences.js';
import { projectOutreachKey } from './project-outreach.js';

/*
 * W4's re-staff invite (`quality.invite`) and W5's Bring back (`projects.reactivate`)
 * both email an expert about a project. Whichever goes first, the other one sends
 * nothing for 7 days and tells ops when the expert was contacted.
 */

const database = useTestDatabase();
const pay = { rateMinor: 9000, currency: 'GBP', rateUnit: 'hour' as const };

interface Outcome {
  expertId: string;
  result: string;
  contactedAt?: string | Date;
}

/** One expert who finished a project 60 days ago with a Re-staff priority review, and a new active project. */
async function setup() {
  const { db } = database;
  const session = await signInOps(db);
  const expert = await insertAccount(db, 'expert');
  // Bring back and invites are optional topics, off until the expert ticks them (C33).
  await saveContactPreferences(db, expert.id, {
    channels: ['email'],
    frequency: 'any',
    topics: ['new_projects', 'bring_back', 'reminders'],
  });
  const past = await insertProject(db, session.ops.id, 'completed');
  const next = await insertProject(db, session.ops.id, 'active');
  const assignmentId = newId();
  await db.insert(projectAssignments).values({
    id: assignmentId,
    projectId: past,
    expertId: expert.id,
    status: 'completed',
    assignedBy: session.ops.id,
    assignedAt: new Date(Date.now() - 120 * 86_400_000),
    endedAt: new Date(Date.now() - 60 * 86_400_000),
  });
  await db.insert(assignmentQualityReviews).values({
    assignmentId,
    metrics: {},
    dimensionScores: {},
    composite: 90,
    bandLow: 85,
    bandHigh: 95,
    tier: 'restaff_priority',
    rubricVersion: 'quality-v1',
    complianceBreach: false,
  });

  const restaff = () =>
    session.browser.mutate<{
      invited: boolean;
      alreadyInvited: boolean;
      alreadyContactedAt: string | Date | null;
    }>('ops', 'quality.invite', { projectId: next, expertId: expert.id });
  const bringBack = (idempotencyKey = newId()) =>
    session.browser.mutate<{ outcomes: Outcome[] }>('ops', 'projects.reactivate', {
      projectId: next,
      expertIds: [expert.id],
      pay,
      inactiveDays: 30,
      idempotencyKey,
    });
  const emails = () =>
    db
      .select({ id: notifications.id, type: notifications.type, data: notifications.data })
      .from(notifications)
      .where(and(eq(notifications.recipientUserId, expert.id), eq(notifications.channel, 'email')));
  const invitations = () =>
    db
      .select({ id: projectInvitations.id })
      .from(projectInvitations)
      .where(eq(projectInvitations.projectId, next));
  return { db, session, expert, next, restaff, bringBack, emails, invitations };
}

describe('one outreach per expert per project per 7 days', () => {
  it('stops the re-staff invite after Bring back, and says when', async () => {
    const t = await setup();
    const back = await t.bringBack();
    expect(back.error, JSON.stringify(back.error)).toBeUndefined();
    expect(back.data?.outcomes.map((row) => row.result)).toEqual(['sent']);

    const second = await t.restaff();
    expect(second.error, JSON.stringify(second.error)).toBeUndefined();
    expect(second.data).toMatchObject({ invited: false, alreadyInvited: false });
    expect(second.data?.alreadyContactedAt).not.toBeNull();

    const sent = await t.emails();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.data).toMatchObject({ outreachKey: projectOutreachKey(t.next, t.expert.id) });

    // Both lists show the date instead of a send button.
    const list = await t.session.browser.query<{
      rows: { expertId: string; invited: boolean; contactedAt: string | Date | null }[];
    }>('ops', 'quality.restaff', { projectId: t.next });
    const row = list.data?.rows.find((r) => r.expertId === t.expert.id);
    expect(row?.invited).toBe(false);
    expect(row?.contactedAt).not.toBeNull();
  });

  it('stops Bring back after the re-staff invite, without making an invitation', async () => {
    const t = await setup();
    expect((await t.restaff()).data).toMatchObject({ invited: true, alreadyInvited: false });

    const back = await t.bringBack();
    expect(back.error, JSON.stringify(back.error)).toBeUndefined();
    const [outcome] = back.data?.outcomes ?? [];
    expect(outcome?.result).toBe('already_contacted');
    expect(outcome?.contactedAt).toBeDefined();
    expect(await t.invitations()).toHaveLength(0);
    expect(await t.emails()).toHaveLength(1);

    const dormant = await t.session.browser.query<{
      experts: { expertId: string; contactedAt: string | Date | null }[];
    }>('ops', 'projects.dormant', { inactiveDays: 30, projectId: t.next });
    expect(
      dormant.data?.experts.find((e) => e.expertId === t.expert.id)?.contactedAt,
    ).not.toBeNull();
  });

  it('still answers a repeated Bring back click as already sent', async () => {
    const t = await setup();
    const key = newId();
    expect((await t.bringBack(key)).data?.outcomes[0]?.result).toBe('sent');
    expect((await t.bringBack(key)).data?.outcomes[0]?.result).toBe('already_sent');
    expect((await t.bringBack()).data?.outcomes[0]?.result).toBe('already_contacted');
    expect(await t.emails()).toHaveLength(1);
  });

  it('sends exactly one email when both pages send at the same time', async () => {
    const t = await setup();
    const [restaff, back] = await Promise.all([t.restaff(), t.bringBack()]);
    expect(restaff.error, JSON.stringify(restaff.error)).toBeUndefined();
    expect(back.error, JSON.stringify(back.error)).toBeUndefined();
    const sentByRestaff = restaff.data?.alreadyContactedAt === null;
    const sentByBack = back.data?.outcomes[0]?.result === 'sent';
    expect([sentByRestaff, sentByBack].filter(Boolean)).toHaveLength(1);
    expect(await t.emails()).toHaveLength(1);
  });

  it('allows a new email after 7 days, and ignores one that definitely failed', async () => {
    const t = await setup();
    expect((await t.restaff()).data?.invited).toBe(true);
    // Eight days later.
    await t.db
      .update(notifications)
      .set({ createdAt: sql`now() - interval '8 days'` })
      .where(eq(notifications.recipientUserId, t.expert.id));
    const back = await t.bringBack();
    expect(back.data?.outcomes[0]?.result).toBe('sent');
    expect(await t.emails()).toHaveLength(2);

    // A send the provider refused outright never reached them, so it doesn't count.
    const other = await setup();
    expect((await other.bringBack()).data?.outcomes[0]?.result).toBe('sent');
    await other.db
      .update(notifications)
      .set({ status: 'failed', lastError: 'invalid_message' })
      .where(eq(notifications.recipientUserId, other.expert.id));
    expect((await other.restaff()).data).toMatchObject({ invited: true, alreadyInvited: false });

    // One whose outcome is unknown might have, so it does.
    const unknown = await setup();
    expect((await unknown.bringBack()).data?.outcomes[0]?.result).toBe('sent');
    await unknown.db
      .update(notifications)
      .set({ status: 'failed', lastError: 'unknown_outcome:timeout' })
      .where(eq(notifications.recipientUserId, unknown.expert.id));
    expect((await unknown.restaff()).data?.invited).toBe(false);
  });
});
