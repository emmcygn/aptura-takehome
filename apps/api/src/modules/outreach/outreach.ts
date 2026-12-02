import { createHash, randomBytes } from 'node:crypto';
import type { Env } from '@aptura/config';
import {
  contactSuppressions,
  lockExpertForPersonalData,
  lockExpertsForPersonalData,
  outreachEnrollments,
  prospects,
  prospectSourceRecords,
  users,
  type ContactSuppressionReason,
  type Db,
  type Tx,
} from '@aptura/db';
import type { EmailMessage } from '@aptura/ports';
import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import {
  registerProspectEmailSender,
  sendTemplatedEmail,
} from '../../core/email/send-templated-email.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import type { JobContext } from '../../core/jobs/handler.js';
import { enqueueInTx } from '../../core/jobs/outbox.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';
import { clusterIds, clusterRecords, resolveRoot } from './identity.js';
import { purgeHeldIntake } from './intake/gate.js';
import { sequenceProspectByToken, stopSequencesFor } from './sequences/engine.js';
import {
  firstName,
  latestTemplate,
  POSTAL_ADDRESS,
  renderHtml,
  renderText,
  templateVersion,
  type TemplateKey,
} from './templates.js';

/*
 * Prospects aren't users, so this module sends to them for the shared email layer
 * (docs/email.md). `sendTemplatedEmail(tx, { to: { prospectId }, ... })` lands here: it
 * queues `outreach.deliver_email` in the caller's transaction with the same dedupeKey.
 * The worker renders the enrollment's saved template version and sends through
 * `ports.email`, so the Resend redirect applies.
 */
registerProspectEmailSender(async (tx, email) => {
  const enrollmentId = email.vars.enrollmentId;
  if (typeof enrollmentId !== 'string') throw new Error('outreach emails need vars.enrollmentId');
  await enqueueInTx(tx, 'outreach.deliver_email', { enrollmentId }, { dedupeKey: email.dedupeKey });
});

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const hashEmail = (email: string) =>
  createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

export type SendOutcome =
  | 'queued'
  | 'already_enrolled'
  | 'suppressed'
  | 'converted'
  | 'do_not_contact'
  | 'no_email'
  | 'erased'
  | 'not_found';

/** Every email address seen for a person, from all their records. */
export async function clusterEmails(tx: Tx | Db, ids: readonly string[]): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ email: prospectSourceRecords.emailNorm })
    .from(prospectSourceRecords)
    .where(
      and(
        inArray(prospectSourceRecords.personId, [...ids]),
        isNotNull(prospectSourceRecords.emailNorm),
      ),
    );
  return rows.flatMap(({ email }) => (email === null ? [] : [email.toLowerCase()]));
}

/** Suppressed by any of the person's IDs or any of their email addresses. */
async function isSuppressed(tx: Tx, ids: readonly string[], emails: readonly string[]) {
  const hashes = emails.map(hashEmail);
  const [row] = await tx
    .select({ id: contactSuppressions.id })
    .from(contactSuppressions)
    .where(
      or(
        inArray(contactSuppressions.prospectId, [...ids]),
        hashes.length === 0 ? sql`false` : inArray(contactSuppressions.emailHash, hashes),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The send-time guard, checked when ops sends and again right before the
 * worker sends: suppression, a stopped or converted person, and one
 * enrollment per person per campaign (across every merged ID).
 */
async function guard(
  tx: Tx,
  rootId: string,
  campaign: string | null,
  enrollmentId?: string,
): Promise<Exclude<SendOutcome, 'queued' | 'not_found'> | null> {
  const [root] = await tx.select().from(prospects).where(eq(prospects.id, rootId));
  if (root === undefined || root.erasedAt !== null) return 'erased';
  if (root.status === 'converted') return 'converted';
  if (root.status === 'do_not_contact') return 'do_not_contact';
  if (root.primaryEmail === null) return 'no_email';
  const ids = await clusterIds(tx, rootId);
  if (await isSuppressed(tx, ids, [root.primaryEmail, ...(await clusterEmails(tx, ids))])) {
    return 'suppressed';
  }
  if (campaign !== null) {
    const [enrolled] = await tx
      .select({ id: outreachEnrollments.id })
      .from(outreachEnrollments)
      .where(
        and(
          inArray(outreachEnrollments.prospectId, ids),
          eq(outreachEnrollments.campaign, campaign),
          enrollmentId === undefined ? sql`true` : ne(outreachEnrollments.id, enrollmentId),
        ),
      )
      .limit(1);
    if (enrolled !== undefined) return 'already_enrolled';
  }
  return null;
}

/** Ops sends first-touch outreach. One enrollment per person per campaign. */
export async function startOutreach(
  db: Db,
  input: {
    actorUserId: string;
    prospectIds: readonly string[];
    templateKey: TemplateKey;
    campaign: string;
  },
): Promise<{ results: { prospectId: string; outcome: SendOutcome }[] }> {
  const campaign = input.campaign.trim();
  return retryableTransaction(db, async (tx) => {
    await lockExpertsForPersonalData(tx, [], [input.actorUserId]);
    const template = await latestTemplate(tx, input.templateKey);
    const results: { prospectId: string; outcome: SendOutcome }[] = [];
    const seen = new Set<string>();
    for (const prospectId of [...new Set(input.prospectIds)].sort()) {
      const rootId = await resolveRoot(tx, prospectId);
      if (rootId === undefined) {
        results.push({ prospectId, outcome: 'not_found' });
        continue;
      }
      if (seen.has(rootId)) {
        results.push({ prospectId, outcome: 'already_enrolled' });
        continue;
      }
      seen.add(rootId);
      await tx
        .select({ id: prospects.id })
        .from(prospects)
        .where(eq(prospects.id, rootId))
        .for('update');
      const refused = await guard(tx, rootId, campaign);
      if (refused !== null) {
        results.push({ prospectId, outcome: refused });
        continue;
      }
      const [enrollment] = await tx
        .insert(outreachEnrollments)
        .values({
          prospectId: rootId,
          campaign,
          templateKey: template.key,
          templateVersion: template.version,
          createdBy: input.actorUserId,
        })
        .returning({ id: outreachEnrollments.id });
      if (enrollment === undefined) throw new Error('enrollment insert returned no row');
      await tx
        .update(prospects)
        .set({ status: 'contacted' })
        .where(and(eq(prospects.id, rootId), eq(prospects.status, 'new')));
      await recordModuleEvent(tx, events, {
        actor: { id: input.actorUserId, role: 'ops' },
        type: 'outreach_enrollment.created',
        subjectType: 'outreach_enrollment',
        subjectId: enrollment.id,
        payload: { prospectId: rootId },
      });
      await sendTemplatedEmail(tx, {
        to: { prospectId: rootId },
        template: template.key,
        vars: { enrollmentId: enrollment.id },
        dedupeKey: `outreach.deliver_email:${enrollment.id}`,
      });
      results.push({ prospectId, outcome: 'queued' });
    }
    return { results };
  });
}

/** Sample values for the preview. The invite link is a placeholder, never a live token. */
export async function previewOutreach(
  db: Db,
  env: Pick<Env, 'EXPERT_APP_URL'>,
  input: { templateKey: TemplateKey; prospectId?: string },
) {
  return retryableTransaction(db, async (tx) => {
    const template = await latestTemplate(tx, input.templateKey);
    const rootId =
      input.prospectId === undefined ? undefined : await resolveRoot(tx, input.prospectId);
    const [root] =
      rootId === undefined ? [] : await tx.select().from(prospects).where(eq(prospects.id, rootId));
    const records = rootId === undefined ? [] : await clusterRecords(tx, rootId);
    const vars = variables(env, {
      displayName: root?.displayName ?? 'Dr. Lena Ortiz',
      headline: root?.headline ?? 'Medical oncologist, Riverside Oncology Institute',
      sources: records.map(({ sourceLabel }) => sourceLabel),
      token: 'PREVIEW-TOKEN',
    });
    const text = renderText(template.body, vars);
    return {
      key: template.key,
      version: template.version,
      variables: Object.keys(vars).sort(),
      subject: renderText(template.subject, vars),
      text,
      to: root?.primaryEmail ?? 'lena.ortiz@example.com',
    };
  });
}

function variables(
  env: Pick<Env, 'EXPERT_APP_URL'>,
  input: {
    displayName: string;
    headline: string | null;
    sources: readonly string[];
    token: string;
  },
): Record<string, string> {
  const base = env.EXPERT_APP_URL.replace(/\/$/, '');
  const sources = [...new Set(input.sources)];
  return {
    first_name: firstName(input.displayName),
    full_name: input.displayName,
    headline: input.headline ?? 'your field',
    source_label: sources.length === 0 ? 'a public list' : sources.join(' and '),
    invite_url: `${base}/sign-up?invite=${input.token}`,
    unsubscribe_url: `${base}/unsubscribe?token=${input.token}`,
    privacy_url: `${base}/privacy`,
    postal_address: POSTAL_ADDRESS,
  };
}

type Prepared =
  { kind: 'done' } | { kind: 'send'; message: EmailMessage & { headers: Record<string, string> } };

/**
 * The worker side of an outreach send. Never sends twice: `send_attempted_at`
 * is saved before the email goes out, so a redelivery after a crash finds it
 * and leaves the enrollment for reconciliation instead of resending.
 */
export async function deliverEmail(
  { enrollmentId }: { enrollmentId: string },
  ctx: Pick<JobContext, 'db' | 'env' | 'ports' | 'log'>,
): Promise<void> {
  const prepared = await retryableTransaction(ctx.db, async (tx): Promise<Prepared> => {
    const [enrollment] = await tx
      .select()
      .from(outreachEnrollments)
      .where(eq(outreachEnrollments.id, enrollmentId))
      .for('update');
    if (enrollment === undefined || enrollment.state !== 'queued') return { kind: 'done' };
    if (enrollment.sendAttemptedAt !== null) return { kind: 'done' };
    const rootId = await resolveRoot(tx, enrollment.prospectId);
    const refused =
      rootId === undefined ? 'erased' : await guard(tx, rootId, enrollment.campaign, enrollment.id);
    if (rootId === undefined || refused !== null) {
      await tx
        .update(outreachEnrollments)
        .set({ state: 'stopped', stopReason: refused ?? 'erased' })
        .where(eq(outreachEnrollments.id, enrollment.id));
      return { kind: 'done' };
    }
    const [root] = await tx.select().from(prospects).where(eq(prospects.id, rootId));
    const template = await templateVersion(tx, enrollment.templateKey, enrollment.templateVersion);
    if (root?.primaryEmail == null || template === undefined) return { kind: 'done' };
    const token = randomBytes(32).toString('base64url');
    await tx
      .update(outreachEnrollments)
      .set({ inviteTokenHash: hashToken(token), sendAttemptedAt: sql`now()` })
      .where(eq(outreachEnrollments.id, enrollment.id));
    const records = await clusterRecords(tx, rootId);
    const vars = variables(ctx.env, {
      displayName: root.displayName,
      headline: root.headline,
      sources: records.map(({ sourceLabel }) => sourceLabel),
      token,
    });
    const text = renderText(template.body, vars);
    return {
      kind: 'send',
      message: {
        to: root.primaryEmail,
        subject: renderText(template.subject, vars),
        text,
        html: renderHtml(text),
        // One per enrollment: Resend drops a repeat within 24 hours (docs/email.md).
        messageId: `<${enrollment.id}@outreach.aptura>`,
        idempotencyKey: `outreach:${enrollment.id}`,
        // RFC 8058 one-click unsubscribe. The redirect drops these so a click in the
        // demo inbox can't unsubscribe the real person (docs/email.md).
        headers: {
          'List-Unsubscribe': `<${vars.unsubscribe_url}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      },
    };
  });
  if (prepared.kind === 'done') return;

  const result = await ctx.ports.email.send(prepared.message);
  if (result.status === 'not_accepted' && result.retryable) {
    // Nothing went out. Clear the marker so the redelivery mints a new token and tries again.
    await ctx.db
      .update(outreachEnrollments)
      .set({ sendAttemptedAt: null, inviteTokenHash: null })
      .where(
        and(eq(outreachEnrollments.id, enrollmentId), eq(outreachEnrollments.state, 'queued')),
      );
    throw new Error(`outreach email not accepted: ${result.reason}`);
  }
  await retryableTransaction(ctx.db, async (tx) => {
    if (result.status === 'accepted') {
      await tx
        .update(outreachEnrollments)
        .set({ state: 'sent', sendOutcome: 'accepted', sentAt: sql`now()` })
        .where(eq(outreachEnrollments.id, enrollmentId));
      await recordModuleEvent(tx, events, {
        actor: null,
        type: 'outreach_enrollment.sent',
        subjectType: 'outreach_enrollment',
        subjectId: enrollmentId,
      });
    } else if (result.status === 'not_accepted') {
      await tx
        .update(outreachEnrollments)
        .set({ state: 'stopped', sendOutcome: 'not_accepted', stopReason: 'send_failed' })
        .where(eq(outreachEnrollments.id, enrollmentId));
    } else {
      // Unknown: the server may have taken it. Never resend without reconciliation.
      await tx
        .update(outreachEnrollments)
        .set({ sendOutcome: 'unknown' })
        .where(eq(outreachEnrollments.id, enrollmentId));
    }
  });
  if (result.status !== 'accepted')
    ctx.log.warn({ outcome: result.status }, 'outreach email not sent');
}

/** Adds the person's IDs and email hashes to the global suppression list. */
async function suppress(
  tx: Tx,
  rootId: string,
  reason: ContactSuppressionReason,
  emails: readonly string[],
) {
  await tx.insert(contactSuppressions).values({ prospectId: rootId, reason }).onConflictDoNothing();
  for (const email of new Set(emails.map((value) => value.toLowerCase()))) {
    await tx
      .insert(contactSuppressions)
      .values({ emailHash: hashEmail(email), reason })
      .onConflictDoNothing();
  }
}

/**
 * The unsubscribe link. Always answers the same way, so a token can't be
 * probed. Stops every live enrollment for the person.
 */
export async function unsubscribe(
  db: Db,
  token: string,
  options: { sequences?: boolean } = {},
): Promise<{ ok: true }> {
  await retryableTransaction(db, async (tx) => {
    const [enrollment] = await tx
      .select({ prospectId: outreachEnrollments.prospectId })
      .from(outreachEnrollments)
      .where(eq(outreachEnrollments.inviteTokenHash, hashToken(token)));
    // Sequence emails carry their own tokens; read only with OUTREACH_SEQUENCES=on.
    const prospectId =
      enrollment?.prospectId ??
      (options.sequences === true ? await sequenceProspectByToken(tx, token) : undefined);
    if (prospectId === undefined) return;
    const rootId = await resolveRoot(tx, prospectId);
    if (rootId === undefined) return;
    const [root] = await tx.select().from(prospects).where(eq(prospects.id, rootId)).for('update');
    if (root === undefined) return;
    const ids = await clusterIds(tx, rootId);
    const [already] = await tx
      .select({ id: contactSuppressions.id })
      .from(contactSuppressions)
      .where(eq(contactSuppressions.prospectId, rootId));
    await suppress(tx, rootId, 'unsubscribed', await clusterEmails(tx, ids));
    await tx
      .update(outreachEnrollments)
      .set({ state: 'stopped', stopReason: 'unsubscribed' })
      .where(
        and(
          inArray(outreachEnrollments.prospectId, ids),
          inArray(outreachEnrollments.state, ['queued', 'sent', 'followed_up']),
        ),
      );
    if (options.sequences === true) await stopSequencesFor(tx, ids, 'unsubscribed');
    if (root.status !== 'converted') {
      await tx.update(prospects).set({ status: 'do_not_contact' }).where(eq(prospects.id, rootId));
    }
    if (already === undefined) {
      await recordModuleEvent(tx, events, {
        actor: null,
        type: 'prospect.unsubscribed',
        subjectType: 'prospect',
        subjectId: rootId,
      });
    }
  });
  return { ok: true };
}

/** Links one live, unconverted prospect to a new expert, in the caller's transaction. */
async function linkProspect(
  tx: Tx,
  input: { rootId: string; expertId: string; enrollmentId: string | null },
): Promise<boolean> {
  const [linked] = await tx
    .select({ id: prospects.id })
    .from(prospects)
    .where(eq(prospects.expertUserId, input.expertId));
  if (linked !== undefined) return false;
  const [root] = await tx
    .select()
    .from(prospects)
    .where(eq(prospects.id, input.rootId))
    .for('update');
  if (
    root === undefined ||
    root.mergedInto !== null ||
    root.erasedAt !== null ||
    root.expertUserId !== null
  ) {
    return false;
  }
  await tx
    .update(prospects)
    .set({ status: 'converted', expertUserId: input.expertId, convertedAt: sql`now()` })
    .where(eq(prospects.id, root.id));
  if (input.enrollmentId !== null) {
    await tx
      .update(outreachEnrollments)
      .set({ state: 'converted', convertedAt: sql`now()`, stopReason: null })
      .where(eq(outreachEnrollments.id, input.enrollmentId));
  }
  await recordModuleEvent(tx, events, {
    actor: { id: input.expertId, role: 'expert' },
    type: 'prospect.converted',
    subjectType: 'prospect',
    subjectId: root.id,
    expertId: input.expertId,
    payload: { viaInvite: input.enrollmentId !== null },
  });
  return true;
}

/**
 * Called by the expert app after sign-up. With the invite token it follows the
 * enrollment to the person; without one it links by exact normalized email.
 * Says only whether a link was made: nothing about the prospect reaches experts.
 */
export async function claimInvite(
  db: Db,
  input: { expertId: string; token: string | null },
  options: { sequences?: boolean } = {},
): Promise<{ linked: boolean }> {
  return retryableTransaction(db, async (tx) => {
    await lockExpertForPersonalData(tx, input.expertId);
    const [already] = await tx
      .select({ id: prospects.id })
      .from(prospects)
      .where(eq(prospects.expertUserId, input.expertId));
    if (already !== undefined) return { linked: true };
    if (input.token !== null) {
      const [enrollment] = await tx
        .select({ id: outreachEnrollments.id, prospectId: outreachEnrollments.prospectId })
        .from(outreachEnrollments)
        .where(eq(outreachEnrollments.inviteTokenHash, hashToken(input.token)))
        .for('update');
      if (enrollment !== undefined) {
        const rootId = await resolveRoot(tx, enrollment.prospectId);
        if (rootId !== undefined) {
          const linked = await linkProspect(tx, {
            rootId,
            expertId: input.expertId,
            enrollmentId: enrollment.id,
          });
          return { linked };
        }
      }
      // A sequence email's token (OUTREACH_SEQUENCES=on only).
      const sequenceProspect =
        enrollment === undefined && options.sequences === true
          ? await sequenceProspectByToken(tx, input.token)
          : undefined;
      const sequenceRoot =
        sequenceProspect === undefined ? undefined : await resolveRoot(tx, sequenceProspect);
      if (sequenceRoot !== undefined) {
        const linked = await linkProspect(tx, {
          rootId: sequenceRoot,
          expertId: input.expertId,
          enrollmentId: null,
        });
        if (linked) await stopSequencesFor(tx, await clusterIds(tx, sequenceRoot), 'signed_up');
        return { linked };
      }
    }
    const rootId = await rootByExpertEmail(tx, input.expertId);
    if (rootId === undefined) return { linked: false };
    const linked = await linkProspect(tx, {
      rootId,
      expertId: input.expertId,
      enrollmentId: null,
    });
    if (linked && options.sequences === true) {
      await stopSequencesFor(tx, await clusterIds(tx, rootId), 'signed_up');
    }
    return { linked };
  });
}

/** The live, unconverted prospect with a record whose email matches the expert's. */
async function rootByExpertEmail(tx: Tx | Db, expertId: string): Promise<string | undefined> {
  const rows = await tx.execute<{ root: string }>(sql`
    SELECT DISTINCT coalesce(p.merged_into, p.id) AS root
    FROM ${users} u
    JOIN ${prospectSourceRecords} r ON normalize_email(r.email_norm::text) = u.email_normalized
    JOIN ${prospects} p ON p.id = r.person_id
    WHERE u.id = ${expertId} AND u.role = 'expert' AND u.anonymized_at IS NULL
    ORDER BY 1
    LIMIT 2`);
  // Two different people with the same email is ambiguous; leave it for ops.
  if (rows.length !== 1) return undefined;
  const root = rows[0]?.root;
  if (root === undefined) return undefined;
  const [live] = await tx
    .select({ id: prospects.id })
    .from(prospects)
    .where(
      and(
        eq(prospects.id, root),
        isNull(prospects.mergedInto),
        isNull(prospects.erasedAt),
        isNull(prospects.expertUserId),
      ),
    );
  return live?.id;
}

/**
 * Part of the dedup job: experts who signed up without an invite link but
 * with an email a source already had. Each link is its own transaction,
 * because it locks the expert first.
 */
export async function linkByEmail(db: Db, limit = 100): Promise<number> {
  const candidates = await db.execute<{ expert_id: string }>(sql`
    SELECT DISTINCT u.id AS expert_id
    FROM ${prospectSourceRecords} r
    JOIN ${prospects} p ON p.id = r.person_id
    JOIN ${prospects} root ON root.id = coalesce(p.merged_into, p.id)
    JOIN ${users} u ON u.email_normalized = normalize_email(r.email_norm::text)
    WHERE r.email_norm IS NOT NULL AND u.role = 'expert' AND u.anonymized_at IS NULL
      AND root.expert_user_id IS NULL AND root.erased_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM ${prospects} x WHERE x.expert_user_id = u.id)
    ORDER BY 1
    LIMIT ${limit}`);
  let linked = 0;
  for (const { expert_id: expertId } of candidates) {
    const result = await claimInvite(db, { expertId, token: null });
    if (result.linked) linked += 1;
  }
  return linked;
}

const ERASED_NAME = 'Erased prospect';

/**
 * Clears a person's personal data from every record and ID in their cluster.
 * IDs, the merge log and enrollments stay, and email hashes go on the
 * suppression list so they are never contacted again. Repeat-safe.
 */
export async function scrubProspect(tx: Tx, rootId: string): Promise<boolean> {
  const ids = await clusterIds(tx, rootId);
  const rows = await tx
    .select()
    .from(prospects)
    .where(inArray(prospects.id, ids))
    .orderBy(asc(prospects.id))
    .for('update');
  const root = rows.find(({ id }) => id === rootId);
  if (root === undefined) return false;
  const emails = await clusterEmails(tx, ids);
  if (root.primaryEmail !== null) emails.push(root.primaryEmail);
  await suppress(tx, rootId, 'erased', emails);
  // The intake gateway may still hold a queued or quarantined copy of them.
  await purgeHeldIntake(tx, emails.map(hashEmail));
  await tx
    .update(prospectSourceRecords)
    .set({
      raw: {},
      emailNorm: null,
      linkedinSlug: null,
      npi: null,
      orcid: null,
      phoneE164: null,
      fullNameNorm: null,
      employerNorm: null,
      title: null,
      domains: [],
    })
    .where(inArray(prospectSourceRecords.personId, ids));
  await tx
    .update(prospects)
    .set({
      displayName: ERASED_NAME,
      primaryEmail: null,
      headline: null,
      domains: [],
      erasedAt: sql`coalesce(${prospects.erasedAt}, now())`,
    })
    .where(inArray(prospects.id, ids));
  await tx
    .update(prospects)
    .set({ status: 'do_not_contact' })
    .where(and(inArray(prospects.id, ids), isNull(prospects.expertUserId)));
  await tx
    .update(outreachEnrollments)
    .set({ state: 'stopped', stopReason: 'erased', inviteTokenHash: null })
    .where(
      and(
        inArray(outreachEnrollments.prospectId, ids),
        inArray(outreachEnrollments.state, ['queued', 'sent', 'followed_up']),
      ),
    );
  return root.erasedAt === null;
}

/** Ops erases a prospect who asked (GDPR Art. 17) or passed the retention window. */
export async function eraseProspect(
  db: Db,
  input: { prospectId: string; actorUserId: string },
): Promise<{ erased: boolean }> {
  return retryableTransaction(db, async (tx) => {
    await lockExpertsForPersonalData(tx, [], [input.actorUserId]);
    const rootId = await resolveRoot(tx, input.prospectId);
    if (rootId === undefined) return { erased: false };
    const first = await scrubProspect(tx, rootId);
    if (first) {
      await recordModuleEvent(tx, events, {
        actor: { id: input.actorUserId, role: 'ops' },
        type: 'prospect.erased',
        subjectType: 'prospect',
        subjectId: rootId,
      });
    }
    return { erased: true };
  });
}
