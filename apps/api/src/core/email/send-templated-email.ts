import { createHash } from 'node:crypto';
import { notifications, prospects, users, type Tx } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { enqueueInTx } from '../jobs/outbox.js';
import {
  contactPreferenceBlock,
  expertIdForEmail,
  topicForTemplate,
  type PreferenceBlock,
} from './contact-preferences.js';
import { claimProjectOutreach, projectOutreachKey } from './project-outreach.js';
import { parseTemplateVars, renderTemplate } from './templates/catalog.js';

/*
 * The one way to send an email:
 *
 *   sendTemplatedEmail(tx, { to: { userId } | { prospectId }, template, vars, dedupeKey })
 *
 * It writes in the caller's transaction, so the email is queued if and only if the
 * caller commits. The worker sends it after commit (`email.send`). The same dedupeKey
 * never queues a second email. An email whose outcome is unknown is never resent
 * automatically (docs/email.md).
 */

export type EmailTarget = { userId: string } | { prospectId: string };

export interface TemplatedEmail {
  to: EmailTarget;
  /** A key from `templates/catalog.ts`, or a template the prospect sender owns. */
  template: string;
  /** Checked against the template's schema now and again when sending. */
  vars: Record<string, unknown>;
  /** Globally unique for this email, e.g. `offer.sent:<offerId>`. A retry queues nothing new. */
  dedupeKey: string;
  /**
   * Set for an email that asks an expert to work on a project. Only one is sent per
   * expert and project in 7 days, across every page that sends one (`project-outreach.ts`).
   */
  outreach?: { projectId: string };
}

export interface QueuedEmail {
  /** False when the recipient is gone (erased or missing), or was contacted too recently. */
  queued: boolean;
  /** The `notifications` row, for user recipients. */
  notificationId?: string;
  /** Set when `outreach` refused it: when this expert was last contacted about the project. */
  alreadyContactedAt?: Date;
  /** Set when the expert's contact preferences refused it (`contact-preferences.ts`). */
  blockedBy?: PreferenceBlock;
}

/**
 * Prospects aren't users, so the outreach module, which owns them, sends to them. It
 * registers this once at import. It must queue through the outbox in `tx` and use
 * `dedupeKey`. Every send still goes through the same email port, so the redirect
 * applies.
 */
export type ProspectEmailSender = (
  tx: Tx,
  email: TemplatedEmail & { to: { prospectId: string } },
) => Promise<void>;

let prospectSender: ProspectEmailSender | undefined;

export function registerProspectEmailSender(sender: ProspectEmailSender): void {
  if (prospectSender !== undefined && prospectSender !== sender) {
    throw new Error('A prospect email sender is already registered');
  }
  prospectSender = sender;
}

/** For tests only. */
export function resetProspectEmailSender(): void {
  prospectSender = undefined;
}

/** A stable UUID for one dedupe key, so a repeat finds the same row. */
export function emailIdFor(dedupeKey: string): string {
  const hex = createHash('sha256').update(`email:${dedupeKey}`).digest('hex');
  const variant = ((parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function sendTemplatedEmail(tx: Tx, email: TemplatedEmail): Promise<QueuedEmail> {
  const key = email.dedupeKey;
  if (typeof key !== 'string' || key.length === 0 || key.length > 200) {
    throw new Error('sendTemplatedEmail needs a dedupeKey of 1 to 200 characters');
  }
  if ('prospectId' in email.to) {
    if (prospectSender === undefined) {
      throw new Error('No prospect email sender is registered; the outreach module provides it');
    }
    // A prospect who is already an expert gets the expert's preferences too.
    const [prospect] = await tx
      .select({ email: prospects.primaryEmail })
      .from(prospects)
      .where(eq(prospects.id, email.to.prospectId));
    const expertId =
      prospect?.email == null ? undefined : await expertIdForEmail(tx, prospect.email);
    if (expertId !== undefined) {
      const blockedBy = await contactPreferenceBlock(tx, {
        expertId,
        template: email.template,
        ...(email.outreach === undefined ? {} : { projectId: email.outreach.projectId }),
      });
      if (blockedBy !== null) return { queued: false, blockedBy };
    }
    await prospectSender(tx, { ...email, to: { prospectId: email.to.prospectId } });
    return { queued: true };
  }

  const vars = parseTemplateVars(email.template, email.vars);
  const { subject } = renderTemplate(email.template, vars);
  const userId = email.to.userId;
  // KEY SHARE waits for an erasure in progress (FOR UPDATE), then sees the erased user.
  // An erasure that starts later waits for this transaction and deletes the row.
  const [recipient] = await tx
    .select({ id: users.id, anonymizedAt: users.anonymizedAt })
    .from(users)
    .where(eq(users.id, userId))
    .for('key share');
  if (recipient === undefined || recipient.anonymizedAt !== null) return { queued: false };

  const blockedBy = await contactPreferenceBlock(tx, {
    expertId: userId,
    template: email.template,
    ...(email.outreach === undefined ? {} : { projectId: email.outreach.projectId }),
  });
  if (blockedBy !== null) return { queued: false, blockedBy };
  const topic = topicForTemplate(email.template);

  const id = emailIdFor(key);
  const outreachKey =
    email.outreach === undefined ? undefined : projectOutreachKey(email.outreach.projectId, userId);
  if (email.outreach !== undefined) {
    const contactedAt = await claimProjectOutreach(
      tx,
      { projectId: email.outreach.projectId, expertId: userId },
      id,
    );
    if (contactedAt !== null) return { queued: false, alreadyContactedAt: contactedAt };
  }
  const inserted = await tx
    .insert(notifications)
    .values({
      id,
      recipientUserId: userId,
      type: email.template,
      channel: 'email',
      status: 'pending',
      title: subject,
      data: {
        template: email.template,
        vars,
        ...(outreachKey === undefined ? {} : { outreachKey }),
        ...(topic === undefined ? {} : { topic }),
      },
    })
    .onConflictDoNothing({ target: notifications.id })
    .returning({ id: notifications.id });
  if (inserted.length === 0) {
    const [existing] = await tx
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.id, id),
          eq(notifications.recipientUserId, userId),
          eq(notifications.type, email.template),
          eq(notifications.channel, 'email'),
        ),
      );
    if (existing === undefined) throw new Error('This email dedupeKey was used for another email');
  }
  await enqueueInTx(tx, 'email.send', { notificationId: id }, { dedupeKey: `email.send:${id}` });
  return { queued: true, notificationId: id };
}
