import { applications, jobs, notifications, users, type Db } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { resetDemo, ResetRefused } from '../../core/demo-reset/reset.js';
import { emailIdFor, sendTemplatedEmail } from '../../core/email/send-templated-email.js';
import { AppError } from '../../core/errors/app-error.js';
import { retryableTransaction } from '../../core/transaction.js';
import { localDatabase, NUDGE_REASONS, readStuckBoard, type ReasonCode } from './stuck-board.js';

type ActionContext = Pick<Context, 'db' | 'env'>;

/** What the expert is told, and where the button takes them, for each reason ops can nudge. */
const NUDGES: Partial<Record<ReasonCode, { message: string; label: string; path: string }>> = {
  draft_not_submitted: {
    message: 'You started an application but have not submitted it yet.',
    label: 'Finish your application',
    path: '/applications',
  },
  assessment_not_started: {
    message: 'Your assessment is ready for you to take.',
    label: 'Open your assessment',
    path: '/applications',
  },
  quiz_not_submitted: {
    message: 'You started the quiz but have not handed it in yet.',
    label: 'Continue the quiz',
    path: '/applications',
  },
  offer_unanswered: {
    message: 'Your offer is waiting for your reply.',
    label: 'Review your offer',
    path: '/onboarding',
  },
  identity_not_started: {
    message: 'Your identity check has not been started yet.',
    label: 'Start identity check',
    path: '/onboarding',
  },
  identity_pending: {
    message: 'Your identity check has not been finished yet.',
    label: 'Finish identity check',
    path: '/onboarding',
  },
  identity_failed: {
    message: 'Your last identity check did not go through. You can try again.',
    label: 'Try identity check again',
    path: '/onboarding',
  },
  identity_expired: {
    message: 'Your identity check has expired and needs to be done again.',
    label: 'Redo identity check',
    path: '/onboarding',
  },
  contract_not_started: {
    message: 'Your agreement is ready for you to sign.',
    label: 'Sign your agreement',
    path: '/onboarding',
  },
  contract_unsigned: {
    message: 'Your agreement is still waiting for your signature.',
    label: 'Sign your agreement',
    path: '/onboarding',
  },
  contract_declined: {
    message: 'Your agreement was declined. You can review it and sign when you are ready.',
    label: 'Review your agreement',
    path: '/onboarding',
  },
  contract_voided: {
    message: 'Your earlier agreement was cancelled. A new one is ready to sign.',
    label: 'Sign your agreement',
    path: '/onboarding',
  },
};

const refused = (reason: string, message: string, code: 'CONFLICT' | 'FORBIDDEN' = 'CONFLICT') =>
  new AppError({ code, reason, message });

export type NudgeResult = { status: 'queued' | 'already_sent'; sentTo: string };

/**
 * Emails the expert a reminder about where they are stuck. The reason is read again
 * from saved state, never from the browser. One reminder per application, reason and
 * day: a second click, or a second ops user, queues nothing new.
 */
export async function nudgeExpert(
  ctx: ActionContext,
  input: { applicationId: string },
): Promise<NudgeResult> {
  const board = await readStuckBoard(
    ctx.db,
    { applicationId: input.applicationId },
    { canMoveBack: false },
  );
  const row = board.rows[0];
  if (row === undefined || !NUDGE_REASONS.has(row.reasonCode)) {
    throw refused('nothing_to_nudge', 'This has changed. Reload the board and try again.');
  }
  const copy = NUDGES[row.reasonCode];
  if (copy === undefined) throw refused('nothing_to_nudge', 'This has changed. Reload the board.');
  const day = new Date().toISOString().slice(0, 10);
  const dedupeKey = `stuck.nudge:${row.applicationId}:${row.reasonCode}:${day}`;
  return retryableTransaction(ctx.db, async (tx) => {
    const [expert] = await tx
      .select({ fullName: users.fullName })
      .from(users)
      .where(eq(users.id, row.expertId));
    if (expert === undefined) throw refused('nothing_to_nudge', 'This expert is unavailable.');
    const [existing] = await tx
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.id, emailIdFor(dedupeKey)));
    const result = await sendTemplatedEmail(tx, {
      to: { userId: row.expertId },
      template: 'expert.nudge',
      vars: {
        firstName: expert.fullName.split(' ')[0] ?? expert.fullName,
        jobTitle: row.jobTitle,
        message: copy.message,
        actionLabel: copy.label,
        actionUrl: `${ctx.env.EXPERT_APP_URL.replace(/\/$/, '')}${copy.path}`,
      },
      dedupeKey,
    });
    if (result.blockedBy !== undefined) {
      throw refused(
        'expert_unavailable',
        'This expert turned off reminder emails in their contact preferences.',
      );
    }
    if (!result.queued) {
      throw refused('expert_unavailable', 'This expert cannot be emailed.');
    }
    return { status: existing === undefined ? 'queued' : 'already_sent', sentTo: row.expertName };
  });
}

export type MoveBackResult = { lines: string[] };

/** `demo:reset --back 1` for one application. Local demo databases only. */
export async function moveBack(
  ctx: ActionContext,
  input: { applicationId: string },
): Promise<MoveBackResult> {
  if (!localDatabase(ctx.env)) {
    throw refused(
      'local_only',
      'Moving someone back only works on a local demo database.',
      'FORBIDDEN',
    );
  }
  const [target] = await (ctx.db as Db)
    .select({ email: users.email, jobId: jobs.id })
    .from(applications)
    .innerJoin(users, eq(users.id, applications.expertId))
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(and(eq(applications.id, input.applicationId)));
  if (target === undefined) throw refused('not_found', 'This application is unavailable.');
  try {
    const result = await resetDemo(
      ctx.db,
      { kind: 'one', email: target.email, job: target.jobId, back: 1 },
      { apply: true },
    );
    return { lines: result.lines };
  } catch (error) {
    if (error instanceof ResetRefused) throw refused('cannot_move_back', error.message);
    throw error;
  }
}
