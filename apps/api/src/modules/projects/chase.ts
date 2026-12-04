import { notifications, users, type Db } from '@aptura/db';
import { eq, inArray } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { emailIdFor, sendTemplatedEmail } from '../../core/email/send-templated-email.js';
import { retryableTransaction } from '../../core/transaction.js';
import { isChaseable, readProjectPipeline, type ChaseableColumn } from './pipeline.js';

type ChaseContext = Pick<Context, 'db' | 'env'>;

export type ChaseCopy = { message: string; actionLabel: string; path: string };

/** One concrete missing step per column, in the same plain voice as the existing nudge email. */
export function chaseCopy(column: ChaseableColumn): ChaseCopy {
  switch (column) {
    case 'invited':
      return {
        message: 'Your project invitation is waiting for your reply.',
        actionLabel: 'Review your invitation',
        path: '/projects',
      };
    case 'test':
      return {
        message: 'Your project test is ready, or still needs to be handed in.',
        actionLabel: 'Continue your test',
        path: '/assessments',
      };
    case 'identity':
      return {
        message: 'Your identity check still needs to be completed.',
        actionLabel: 'Complete identity check',
        path: '/profile/id-check',
      };
    case 'bank':
      return {
        message: 'Add your bank details so we can pay you when the work is complete.',
        actionLabel: 'Add bank details',
        path: '/profile',
      };
    case 'terms':
      return {
        message: 'Your project terms or agreement are still waiting for your signature.',
        actionLabel: 'Review your terms',
        path: '/onboarding',
      };
  }
}

export type ChaseResult = {
  queued: number;
  alreadySent: number;
  skipped: { expertId: string; reason: string }[];
};

export async function chaseProjectExperts(
  ctx: ChaseContext,
  input: { projectId: string; expertIds: readonly string[] },
): Promise<ChaseResult> {
  const pipeline = await readProjectPipeline(ctx.db, input.projectId);
  const requested = [...new Set(input.expertIds)];
  const cards = new Map(pipeline.cards.map((card) => [card.expertId, card]));
  const names =
    requested.length === 0
      ? new Map<string, string>()
      : new Map(
          (
            await (ctx.db as Db)
              .select({ id: users.id, name: users.fullName })
              .from(users)
              .where(inArray(users.id, requested))
          ).map((row) => [row.id, row.name]),
        );
  const day = new Date().toISOString().slice(0, 10);
  return retryableTransaction(ctx.db, async (tx) => {
    const result: ChaseResult = { queued: 0, alreadySent: 0, skipped: [] };
    for (const expertId of requested) {
      const card = cards.get(expertId);
      if (card === undefined) {
        result.skipped.push({ expertId, reason: 'This expert is no longer on this project.' });
        continue;
      }
      if (!isChaseable(card.column)) {
        result.skipped.push({ expertId, reason: 'There is no step to chase in this column.' });
        continue;
      }
      const copy = chaseCopy(card.column);
      const dedupeKey = `project.chase:${input.projectId}:${expertId}:${card.column}:${day}`;
      const id = emailIdFor(dedupeKey);
      const [existing] = await tx
        .select({ id: notifications.id })
        .from(notifications)
        .where(eq(notifications.id, id));
      if (existing !== undefined) {
        result.alreadySent += 1;
        continue;
      }
      const fullName = names.get(expertId);
      if (fullName === undefined) {
        result.skipped.push({ expertId, reason: 'This expert cannot be emailed.' });
        continue;
      }
      const email = await sendTemplatedEmail(tx, {
        to: { userId: expertId },
        template: 'expert.nudge',
        vars: {
          firstName: fullName.trim().split(/\s+/)[0] ?? fullName,
          jobTitle: pipeline.mainJob?.title ?? pipeline.project.name,
          message: copy.message,
          actionLabel: copy.actionLabel,
          actionUrl: `${ctx.env.EXPERT_APP_URL.replace(/\/$/, '')}${copy.path}`,
        },
        dedupeKey,
      });
      if (email.blockedBy !== undefined) {
        result.skipped.push({
          expertId,
          reason: 'This expert turned off reminder emails in their contact preferences.',
        });
      } else if (!email.queued) {
        result.skipped.push({ expertId, reason: 'This expert cannot be emailed.' });
      } else {
        result.queued += 1;
      }
    }
    return result;
  });
}
