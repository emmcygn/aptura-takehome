import { isApprovedDemo, type Env } from '@aptura/config';
import { notifications, users, type Db } from '@aptura/db';
import type { EmailPort, EmailSendResult } from '@aptura/ports';
import { and, eq, sql } from 'drizzle-orm';
import type { JobContext } from '../../core/jobs/handler.js';
import { retryableTransaction } from '../../core/transaction.js';
import { renderTemplate } from '../../core/email/templates/catalog.js';
import { topicUnsubscribeFor } from '../../core/email/topic-unsubscribe.js';
import type { RenderContext } from '../../core/email/templates/layout.js';

/*
 * Sends one email `notifications` row. The row's `last_error` tracks a send in flight:
 *
 *   pending, last_error null or `retry:<reason>`  ->  claim: attempts + 1, last_error `sending`
 *   then by the port's result:
 *     accepted                    ->  sent
 *     not accepted, retryable     ->  pending, `retry:<reason>`, and throw so the queue retries
 *     not accepted, not retryable ->  failed, `<reason>`
 *     unknown                     ->  failed, `unknown_outcome:<reason>`
 *
 * A delivery that finds `sending` means an earlier try stopped mid-send and may have
 * sent. It marks the row `unknown_outcome:interrupted` and never sends again. A person
 * checks the provider (Resend's dashboard or Mailpit) and resends by hand if needed.
 */

export const MAX_EMAIL_ATTEMPTS = 5;

export class RetryEmailError extends Error {
  constructor(reason: string) {
    super(`Email not accepted yet (${reason}); the queue will retry`);
    this.name = 'RetryEmailError';
  }
}

type Claim =
  { to: string; template: string; vars: unknown; recipientId: string } | { done: string };

function claim(db: Db, notificationId: string): Promise<Claim> {
  return retryableTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        channel: notifications.channel,
        status: notifications.status,
        lastError: notifications.lastError,
        attempts: notifications.attempts,
        data: notifications.data,
        email: users.email,
        recipientId: users.id,
        anonymizedAt: users.anonymizedAt,
      })
      .from(notifications)
      .innerJoin(users, eq(users.id, notifications.recipientUserId))
      .where(eq(notifications.id, notificationId))
      .for('update', { of: notifications });
    if (row === undefined) return { done: 'missing' };
    if (row.channel !== 'email' || row.status !== 'pending') return { done: row.status };
    const settle = async (lastError: string) => {
      await tx
        .update(notifications)
        .set({ status: 'failed', lastError })
        .where(eq(notifications.id, notificationId));
      return { done: lastError };
    };
    if (row.anonymizedAt !== null) return settle('recipient_erased');
    if (row.lastError === 'sending') return settle('unknown_outcome:interrupted');
    if (row.attempts >= MAX_EMAIL_ATTEMPTS) return settle('gave_up');
    const data = row.data as { template?: unknown; vars?: unknown };
    if (typeof data.template !== 'string') return settle('invalid_template');
    await tx
      .update(notifications)
      .set({ attempts: sql`${notifications.attempts} + 1`, lastError: 'sending' })
      .where(eq(notifications.id, notificationId));
    return {
      to: row.email,
      template: data.template,
      vars: data.vars,
      recipientId: row.recipientId,
    };
  });
}

function record(db: Db, notificationId: string, result: EmailSendResult): Promise<void> {
  const change =
    result.status === 'accepted'
      ? {
          status: 'sent' as const,
          lastError: null,
          sentAt: sql`now()`,
          ...(result.providerId === undefined
            ? {}
            : {
                data: sql`${notifications.data} || ${JSON.stringify({ providerId: result.providerId })}::jsonb`,
              }),
        }
      : result.status === 'unknown'
        ? { status: 'failed' as const, lastError: `unknown_outcome:${result.reason}` }
        : result.retryable
          ? { status: 'pending' as const, lastError: `retry:${result.reason}` }
          : { status: 'failed' as const, lastError: result.reason };
  return retryableTransaction(db, async (tx) => {
    await tx
      .update(notifications)
      .set(change)
      .where(and(eq(notifications.id, notificationId), eq(notifications.lastError, 'sending')));
  });
}

/**
 * Real email needs the sender's real postal address (CAN-SPAM, PECR reg 23). Production
 * outside the approved demo refuses to send with the placeholder (C55).
 */
export function postalAddressProblem(
  env: Pick<Env, 'NODE_ENV' | 'POSTAL_ADDRESS'> & Parameters<typeof isApprovedDemo>[0],
): boolean {
  if (env.NODE_ENV !== 'production' || isApprovedDemo(env)) return false;
  return env.POSTAL_ADDRESS === undefined || /placeholder|example/i.test(env.POSTAL_ADDRESS);
}

/** Renders and sends, with the row ID as the provider's idempotency key. */
export async function sendClaimed(
  email: EmailPort,
  notificationId: string,
  claimed: { to: string; template: string; vars: unknown },
  brandOrigin?: string,
  context: Omit<RenderContext, 'brandOrigin'> = {},
): Promise<EmailSendResult> {
  let rendered;
  try {
    rendered = renderTemplate(claimed.template, claimed.vars, brandOrigin, context);
  } catch {
    return { status: 'not_accepted', retryable: false, reason: 'invalid_message' };
  }
  return email.send({
    to: claimed.to,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    ...(rendered.headers === undefined ? {} : { headers: rendered.headers }),
    messageId: `<${notificationId}@email.aptura>`,
    idempotencyKey: notificationId,
  });
}

export async function deliverEmail(
  { notificationId }: { notificationId: string },
  {
    db,
    ports,
    log,
    env,
  }: Pick<JobContext, 'db' | 'ports' | 'log'> & Partial<Pick<JobContext, 'env'>>,
): Promise<void> {
  const claimed = await claim(db, notificationId);
  if ('done' in claimed) {
    if (claimed.done.startsWith('unknown_outcome')) {
      log.warn(
        { notificationId },
        'email outcome unknown; check the provider before resending by hand',
      );
    }
    return;
  }
  if (env !== undefined && postalAddressProblem(env)) {
    log.warn({ notificationId }, 'email not sent: POSTAL_ADDRESS is not set');
    await db
      .update(notifications)
      .set({ status: 'failed', lastError: 'postal_address_missing' })
      .where(and(eq(notifications.id, notificationId), eq(notifications.lastError, 'sending')));
    return;
  }
  // An email with an optional topic carries the link that turns that topic off (C23).
  const context: Omit<RenderContext, 'brandOrigin'> =
    env === undefined
      ? {}
      : {
          topicUnsubscribe: topicUnsubscribeFor(env, claimed.recipientId, claimed.template),
          postalAddress: env.POSTAL_ADDRESS,
        };
  const result = await sendClaimed(
    ports.email,
    notificationId,
    claimed,
    env?.EXPERT_APP_URL,
    context,
  );
  await record(db, notificationId, result);
  if (result.status === 'unknown') {
    log.warn(
      { notificationId, reason: result.reason },
      'email outcome unknown; check the provider before resending by hand',
    );
  } else if (result.status === 'not_accepted' && result.retryable) {
    throw new RetryEmailError(result.reason);
  } else if (result.status === 'not_accepted') {
    log.warn({ notificationId, reason: result.reason }, 'email not accepted');
  }
}
