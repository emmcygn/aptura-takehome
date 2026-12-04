import {
  CONTACT_CHANNELS,
  CONTACT_FREQUENCIES,
  CONTACT_TOPICS,
  expertContactPreferences,
  expertProfiles,
  notifications,
  projects,
  users,
  type ContactTopic,
  type Db,
  type Tx,
} from '@aptura/db';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

/*
 * How an expert wants to hear from us, and the one rule every optional email obeys.
 *
 * `sendTemplatedEmail` (and the prospect path, outreach and sequences) call
 * `contactPreferenceBlock` before queueing. Transactional email (offer, payout, welcome,
 * assessment result) has no topic and is never blocked here. Unsubscribe is a separate,
 * stronger rule (`contact_suppressions`): it blocks even when preferences say "any".
 */

export const contactPreferencesSchema = z.strictObject({
  channels: z.array(z.enum(CONTACT_CHANNELS)).max(CONTACT_CHANNELS.length),
  frequency: z.enum(CONTACT_FREQUENCIES),
  topics: z.array(z.enum(CONTACT_TOPICS)).max(CONTACT_TOPICS.length),
});
export type ContactPreferences = z.infer<typeof contactPreferencesSchema>;

export const DEFAULT_CONTACT_PREFERENCES: ContactPreferences = {
  channels: ['email'],
  frequency: 'any',
  topics: ['new_projects', 'bring_back', 'reminders'],
};

/** Which optional topic a template belongs to. Absent = transactional, always sent. */
export const TEMPLATE_TOPICS: Readonly<Record<string, ContactTopic>> = {
  'project.invited': 'new_projects',
  'outreach.first_touch': 'new_projects',
  'expert.reactivation': 'bring_back',
  'expert.nudge': 'reminders',
  'expert.call_invite': 'reminders',
};

export function topicForTemplate(template: string): ContactTopic | undefined {
  if (Object.hasOwn(TEMPLATE_TOPICS, template)) return TEMPLATE_TOPICS[template];
  // Prospect outreach and sequence templates are all first-touch opportunity email.
  if (template.startsWith('outreach.') || template.startsWith('sequence.')) return 'new_projects';
  return undefined;
}

export const DIGEST_WINDOW_DAYS = 7;

export type PreferenceBlock = 'channel_off' | 'topic_off' | 'weekly_digest' | 'not_matching';

export async function readContactPreferences(
  db: Db | Tx,
  expertId: string,
): Promise<ContactPreferences> {
  const [row] = await db
    .select({
      channels: expertContactPreferences.channels,
      frequency: expertContactPreferences.frequency,
      topics: expertContactPreferences.topics,
    })
    .from(expertContactPreferences)
    .where(eq(expertContactPreferences.expertId, expertId));
  return row === undefined ? DEFAULT_CONTACT_PREFERENCES : contactPreferencesSchema.parse(row);
}

export async function saveContactPreferences(
  db: Db | Tx,
  expertId: string,
  input: ContactPreferences,
): Promise<ContactPreferences> {
  const values = {
    channels: [...new Set(input.channels)],
    frequency: input.frequency,
    topics: [...new Set(input.topics)],
    updatedAt: sql`now()`,
  };
  await db
    .insert(expertContactPreferences)
    .values({ expertId, ...values })
    .onConflictDoUpdate({ target: expertContactPreferences.expertId, set: values });
  return readContactPreferences(db, expertId);
}

/** The expert user behind an email address, for prospect sends. */
export async function expertIdForEmail(tx: Db | Tx, email: string): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: users.id })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(sql`lower(${users.email}) = ${email.trim().toLowerCase()}`)
    .limit(1);
  return row?.id;
}

/**
 * The one check. Returns why this email must not go, or null to send.
 * `projectId` is the project an opportunity email is about, for "only matching projects".
 */
export async function contactPreferenceBlock(
  tx: Db | Tx,
  input: { expertId: string; template: string; projectId?: string },
): Promise<PreferenceBlock | null> {
  const topic = topicForTemplate(input.template);
  if (topic === undefined) return null;
  const prefs = await readContactPreferences(tx, input.expertId);
  if (!prefs.channels.includes('email')) return 'channel_off';
  if (!prefs.topics.includes(topic)) return 'topic_off';
  if (prefs.frequency === 'weekly_digest') {
    const [recent] = await tx
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.recipientUserId, input.expertId),
          eq(notifications.channel, 'email'),
          sql`${notifications.data}->>'topic' IS NOT NULL`,
          sql`${notifications.status} <> 'failed'`,
          sql`${notifications.createdAt} > now() - make_interval(days => ${DIGEST_WINDOW_DAYS})`,
        ),
      )
      .limit(1);
    if (recent !== undefined) return 'weekly_digest';
  }
  if (prefs.frequency === 'matching_only' && topic !== 'reminders') {
    if (input.projectId === undefined) return 'not_matching';
    const [match] = await tx
      .select({ id: projects.id })
      .from(projects)
      .innerJoin(expertProfiles, eq(expertProfiles.userId, input.expertId))
      .where(
        and(
          eq(projects.id, input.projectId),
          sql`(${projects.requiredSkills} && ${expertProfiles.skills} OR ${projects.requiredDomains} && ${expertProfiles.domains})`,
        ),
      )
      .limit(1);
    if (match === undefined) return 'not_matching';
  }
  return null;
}
