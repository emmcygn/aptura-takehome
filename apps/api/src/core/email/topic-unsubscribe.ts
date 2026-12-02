import { createHmac, timingSafeEqual } from 'node:crypto';
import { CONTACT_TOPICS, type ContactTopic, type Db } from '@aptura/db';
import {
  readContactPreferences,
  saveContactPreferences,
  topicForTemplate,
} from './contact-preferences.js';
import type { TopicUnsubscribe } from './templates/layout.js';

/*
 * The unsubscribe link on every expert email with an optional topic (C23, EM-1).
 * Bring back and project invites are marketing-type email (PECR reg 22, CAN-SPAM, CASL),
 * so each one carries a link, and the List-Unsubscribe headers, that turns its topic off.
 *
 * The token is signed, not stored: `<expertId>.<topic>.<hmac>` with SESSION_SECRET, so
 * no table is needed. It only ever turns one topic off for one expert, so a leaked link
 * can do nothing worse than that.
 */

const TOPIC_LABELS: Record<ContactTopic, string> = {
  new_projects: 'new project invitations',
  bring_back: 'invitations to come back for new projects',
  reminders: 'reminders about your applications',
};

function sign(secret: string, expertId: string, topic: ContactTopic): string {
  return createHmac('sha256', secret)
    .update(`topic-unsubscribe:v1:${expertId}:${topic}`)
    .digest('base64url');
}

export function topicUnsubscribeToken(
  secret: string,
  expertId: string,
  topic: ContactTopic,
): string {
  return `${expertId}.${topic}.${sign(secret, expertId, topic)}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The expert and topic a token names, or null for anything not signed by us. */
export function readTopicUnsubscribeToken(
  secret: string,
  token: string,
): { expertId: string; topic: ContactTopic } | null {
  const [expertId, topic, signature, ...rest] = token.split('.');
  if (rest.length > 0 || expertId === undefined || !UUID.test(expertId)) return null;
  if (!(CONTACT_TOPICS as readonly string[]).includes(topic ?? '')) return null;
  const expected = Buffer.from(sign(secret, expertId, topic as ContactTopic));
  const given = Buffer.from(signature ?? '');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return { expertId, topic: topic as ContactTopic };
}

/** The footer link for one email, or undefined for transactional email (no topic). */
export function topicUnsubscribeFor(
  env: { SESSION_SECRET: string; EXPERT_APP_URL: string },
  expertId: string,
  template: string,
): TopicUnsubscribe | undefined {
  const topic = topicForTemplate(template);
  if (topic === undefined) return undefined;
  const url = new URL('/unsubscribe', env.EXPERT_APP_URL);
  url.searchParams.set('topic', topicUnsubscribeToken(env.SESSION_SECRET, expertId, topic));
  return { url: url.href, label: TOPIC_LABELS[topic] };
}

/** Turns the token's topic off. Same answer for any token, so it reveals nothing. */
export async function unsubscribeFromTopic(
  db: Db,
  secret: string,
  token: string,
): Promise<{ done: true }> {
  const read = readTopicUnsubscribeToken(secret, token);
  if (read === null) return { done: true };
  try {
    const prefs = await readContactPreferences(db, read.expertId);
    if (prefs.topics.includes(read.topic)) {
      await saveContactPreferences(db, read.expertId, {
        ...prefs,
        topics: prefs.topics.filter((topic) => topic !== read.topic),
      });
    }
  } catch {
    // An erased expert has no row to write: there is nothing left to email anyway.
  }
  return { done: true };
}
