import { type Db } from '@aptura/db';
import { MemoryEmail } from '@aptura/ports';
import { describe, expect, it } from 'vitest';
import type { JobContext } from '../jobs/handler.js';
import { retryableTransaction } from '../transaction.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { silentLogger } from '../../testing/logger.js';
import { deliverEmail, postalAddressProblem } from '../../modules/notifications/deliver-email.js';
import { readContactPreferences, saveContactPreferences } from './contact-preferences.js';
import { sendTemplatedEmail } from './send-templated-email.js';
import { SAMPLE_VARS } from './templates/samples.js';
import {
  readTopicUnsubscribeToken,
  topicUnsubscribeToken,
  unsubscribeFromTopic,
} from './topic-unsubscribe.js';

const database = useTestDatabase();
const SECRET = 'test-session-secret-at-least-32-characters-long';
const env = {
  NODE_ENV: 'test',
  SESSION_SECRET: SECRET,
  EXPERT_APP_URL: 'http://localhost:5173',
} as const;

const ctx = (db: Db, email: MemoryEmail) =>
  ({ db, ports: { email }, log: silentLogger, env }) as unknown as Pick<
    JobContext,
    'db' | 'ports' | 'log' | 'env'
  >;

type Template = 'project.invited' | 'expert.reactivation' | 'expert.nudge' | 'payout.sent';

function queue(db: Db, userId: string, template: Template, key: string) {
  return retryableTransaction(db, (tx) =>
    sendTemplatedEmail(tx, {
      to: { userId },
      template,
      vars: SAMPLE_VARS[template],
      dedupeKey: key,
    }),
  );
}

async function optIn(db: Db, expertId: string) {
  await saveContactPreferences(db, expertId, {
    channels: ['email'],
    frequency: 'any',
    topics: ['new_projects', 'bring_back', 'reminders'],
  });
}

describe('optional email topics (C23)', () => {
  it.each(['project.invited', 'expert.reactivation'] as const)(
    '%s carries an unsubscribe link and headers that turn its topic off',
    async (template) => {
      const { db } = database;
      const expert = await insertUser(db, 'expert');
      await optIn(db, expert.id);
      const queued = await queue(db, expert.id, template, `${template}:${expert.id}`);
      const email = new MemoryEmail();
      await deliverEmail({ notificationId: queued.notificationId! }, ctx(db, email));
      const [sent] = email.sent;
      const link = /http:\/\/localhost:5173\/unsubscribe\?topic=[^"\s<>]+/.exec(sent!.text)?.[0];
      expect(link).toBeDefined();
      expect(sent!.html).toContain('Unsubscribe from');
      expect(sent!.headers).toEqual({
        'List-Unsubscribe': `<${link}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      });
      expect(sent!.text).toContain('(placeholder)');

      const token = new URL(link!).searchParams.get('topic')!;
      expect(await unsubscribeFromTopic(db, SECRET, token)).toEqual({ done: true });
      const topic = template === 'project.invited' ? 'new_projects' : 'bring_back';
      expect((await readContactPreferences(db, expert.id)).topics).not.toContain(topic);
      expect(await queue(db, expert.id, template, `${template}:again:${expert.id}`)).toEqual({
        queued: false,
        blockedBy: 'topic_off',
      });
    },
  );

  it('transactional email has no unsubscribe link', async () => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    const queued = await queue(db, expert.id, 'payout.sent', `paid:${expert.id}`);
    const email = new MemoryEmail();
    await deliverEmail({ notificationId: queued.notificationId! }, ctx(db, email));
    expect(email.sent[0]?.text).not.toContain('/unsubscribe');
    expect(email.sent[0]?.headers).toBeUndefined();
  });

  it('refuses a forged or altered token and changes nothing', async () => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    await optIn(db, expert.id);
    const good = topicUnsubscribeToken(SECRET, expert.id, 'bring_back');
    expect(readTopicUnsubscribeToken(SECRET, good)).toEqual({
      expertId: expert.id,
      topic: 'bring_back',
    });
    const forged = [
      topicUnsubscribeToken('another-secret-that-is-32-characters!!', expert.id, 'bring_back'),
      good.replace('bring_back', 'new_projects'),
      `${good}.extra`,
      'not-a-token',
    ];
    for (const token of forged) {
      expect(readTopicUnsubscribeToken(SECRET, token)).toBeNull();
      expect(await unsubscribeFromTopic(db, SECRET, token)).toEqual({ done: true });
    }
    expect((await readContactPreferences(db, expert.id)).topics).toContain('bring_back');
  });
});

describe('postal address (C55)', () => {
  it('blocks real sends in production until a real address is set', () => {
    const production = { NODE_ENV: 'production' } as Parameters<typeof postalAddressProblem>[0];
    expect(postalAddressProblem(production)).toBe(true);
    expect(
      postalAddressProblem({ ...production, POSTAL_ADDRESS: 'Aptura Ltd (placeholder)' }),
    ).toBe(true);
    expect(
      postalAddressProblem({ ...production, POSTAL_ADDRESS: '20 Real Road, London N1 1AA' }),
    ).toBe(false);
    expect(postalAddressProblem({ NODE_ENV: 'development' } as typeof production)).toBe(false);
  });
});
