import { notifications, outboxMessages, users, type Db } from '@aptura/db';
import { MemoryEmail, RedirectEmail, type EmailPort, type EmailSendResult } from '@aptura/ports';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobContext } from '../../core/jobs/handler.js';
import { retryableTransaction } from '../../core/transaction.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { silentLogger } from '../../testing/logger.js';
import { deliverEmail, RetryEmailError } from './deliver-email.js';
import {
  emailIdFor,
  registerProspectEmailSender,
  resetProspectEmailSender,
  sendTemplatedEmail,
} from '../../core/email/send-templated-email.js';
import { SAMPLE_VARS } from '../../core/email/templates/samples.js';

const database = useTestDatabase();

function queue(db: Db, userId: string, dedupeKey: string) {
  return retryableTransaction(db, (tx) =>
    sendTemplatedEmail(tx, {
      to: { userId },
      template: 'expert.welcome',
      vars: SAMPLE_VARS['expert.welcome'],
      dedupeKey,
    }),
  );
}

const ctx = (db: Db, email: EmailPort) =>
  ({ db, ports: { email }, log: silentLogger }) as unknown as Pick<
    JobContext,
    'db' | 'ports' | 'log'
  >;

async function row(db: Db, id: string) {
  const [found] = await db.select().from(notifications).where(eq(notifications.id, id));
  if (found === undefined) throw new Error('no notification');
  return found;
}

afterEach(() => resetProspectEmailSender());

describe('sendTemplatedEmail', () => {
  it('saves one pending email and one send job, however often it is called', async () => {
    const { db } = database;
    const user = await insertUser(db, 'expert');
    const first = await queue(db, user.id, `welcome:${user.id}`);
    const again = await queue(db, user.id, `welcome:${user.id}`);
    expect(first).toEqual({ queued: true, notificationId: emailIdFor(`welcome:${user.id}`) });
    expect(again).toEqual(first);
    const saved = await row(db, first.notificationId ?? '');
    expect(saved).toMatchObject({
      recipientUserId: user.id,
      channel: 'email',
      status: 'pending',
      type: 'expert.welcome',
      title: 'Welcome to Aptura',
      data: { template: 'expert.welcome', vars: SAMPLE_VARS['expert.welcome'] },
    });
    const jobs = await db
      .select({ payload: outboxMessages.payload })
      .from(outboxMessages)
      .where(eq(outboxMessages.jobName, 'email.send'));
    expect(jobs.filter((job) => JSON.stringify(job.payload).includes(saved.id))).toEqual([
      { payload: { notificationId: saved.id } },
    ]);
    // The job holds the row ID only: no address, name or template text.
    expect(JSON.stringify(jobs)).not.toContain(user.email);
    expect(JSON.stringify(jobs)).not.toContain('Lena');
  });

  it('refuses bad vars, and a dedupe key reused for another email', async () => {
    const { db } = database;
    const user = await insertUser(db, 'expert');
    await expect(
      retryableTransaction(db, (tx) =>
        sendTemplatedEmail(tx, {
          to: { userId: user.id },
          template: 'expert.welcome',
          vars: { firstName: 'Lena' },
          dedupeKey: `bad:${user.id}`,
        }),
      ),
    ).rejects.toThrow(/profileUrl/);
    await queue(db, user.id, `shared:${user.id}`);
    await expect(
      retryableTransaction(db, (tx) =>
        sendTemplatedEmail(tx, {
          to: { userId: user.id },
          template: 'payout.sent',
          vars: SAMPLE_VARS['payout.sent'],
          dedupeKey: `shared:${user.id}`,
        }),
      ),
    ).rejects.toThrow(/used for another email/);
  });

  it('queues nothing for an erased recipient', async () => {
    const { db } = database;
    const user = await insertUser(db, 'expert');
    await db
      .update(users)
      .set({ anonymizedAt: sql`now()` })
      .where(eq(users.id, user.id));
    expect(await queue(db, user.id, `erased:${user.id}`)).toEqual({ queued: false });
  });

  it('hands prospects to the registered outreach sender, and refuses without one', async () => {
    const { db } = database;
    const prospect = { prospectId: '00000000-0000-4000-8000-0000000000aa' };
    const send = () =>
      retryableTransaction(db, (tx) =>
        sendTemplatedEmail(tx, {
          to: prospect,
          template: 'outreach.first_touch',
          vars: { enrollmentId: 'x' },
          dedupeKey: 'outreach:x',
        }),
      );
    await expect(send()).rejects.toThrow(/No prospect email sender/);
    const seen: unknown[] = [];
    registerProspectEmailSender((_tx, email) => {
      seen.push(email);
      return Promise.resolve();
    });
    expect(await send()).toEqual({ queued: true });
    expect(seen).toEqual([
      {
        to: prospect,
        template: 'outreach.first_touch',
        vars: { enrollmentId: 'x' },
        dedupeKey: 'outreach:x',
      },
    ]);
  });
});

describe('email.send', () => {
  it('sends once with the row ID as idempotency key, and marks it sent', async () => {
    const { db } = database;
    const user = await insertUser(db, 'expert');
    const { notificationId = '' } = await queue(db, user.id, `send:${user.id}`);
    const email = new MemoryEmail([{ status: 'accepted', providerId: 'resend-123' }]);
    await deliverEmail({ notificationId }, ctx(db, email));
    await deliverEmail({ notificationId }, ctx(db, email));
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]).toMatchObject({
      to: user.email,
      subject: 'Welcome to Aptura',
      idempotencyKey: notificationId,
    });
    expect(await row(db, notificationId)).toMatchObject({
      status: 'sent',
      attempts: 1,
      lastError: null,
      data: { providerId: 'resend-123' },
    });
  });

  it('retries a retryable refusal through the queue, then sends', async () => {
    const { db } = database;
    const user = await insertUser(db, 'expert');
    const { notificationId = '' } = await queue(db, user.id, `retry:${user.id}`);
    const email = new MemoryEmail([
      { status: 'not_accepted', retryable: true, reason: 'rate_limited' },
    ]);
    await expect(deliverEmail({ notificationId }, ctx(db, email))).rejects.toThrow(RetryEmailError);
    expect(await row(db, notificationId)).toMatchObject({
      status: 'pending',
      lastError: 'retry:rate_limited',
    });
    await deliverEmail({ notificationId }, ctx(db, email));
    expect(email.sent).toHaveLength(1);
    expect(await row(db, notificationId)).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it.each<[string, EmailSendResult, string]>([
    [
      'unknown',
      { status: 'unknown', retryable: false, reason: 'timeout' },
      'unknown_outcome:timeout',
    ],
    [
      'refused',
      { status: 'not_accepted', retryable: false, reason: 'provider_rejected' },
      'provider_rejected',
    ],
  ])('never resends an %s outcome automatically', async (_name, outcome, lastError) => {
    const { db } = database;
    const user = await insertUser(db, 'expert');
    const { notificationId = '' } = await queue(db, user.id, `${lastError}:${user.id}`);
    const email = new MemoryEmail([outcome]);
    await deliverEmail({ notificationId }, ctx(db, email));
    await deliverEmail({ notificationId }, ctx(db, email));
    expect(email.sent).toHaveLength(0);
    expect(await row(db, notificationId)).toMatchObject({
      status: 'failed',
      lastError,
      attempts: 1,
    });
  });

  it('never resends after a try that stopped mid-send', async () => {
    const { db } = database;
    const user = await insertUser(db, 'expert');
    const { notificationId = '' } = await queue(db, user.id, `crash:${user.id}`);
    // As if a worker claimed it, called the provider, and died before recording.
    await db
      .update(notifications)
      .set({ attempts: 1, lastError: 'sending' })
      .where(eq(notifications.id, notificationId));
    const email = new MemoryEmail();
    await deliverEmail({ notificationId }, ctx(db, email));
    expect(email.sent).toHaveLength(0);
    expect(await row(db, notificationId)).toMatchObject({
      status: 'failed',
      lastError: 'unknown_outcome:interrupted',
    });
  });

  it('goes only to the redirect inbox when one is set', async () => {
    const { db } = database;
    const user = await insertUser(db, 'expert');
    const { notificationId = '' } = await queue(db, user.id, `redirect:${user.id}`);
    const inbox = new MemoryEmail();
    await deliverEmail({ notificationId }, ctx(db, new RedirectEmail(inbox, 'owner@example.com')));
    expect(inbox.sent.map(({ to }) => to)).toEqual(['owner@example.com']);
    expect(inbox.sent[0]?.subject).toMatch(/^\[to: .\*\*\*@example\.test\] Welcome to Aptura$/);
  });
});
