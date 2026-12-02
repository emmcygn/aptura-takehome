import { z } from 'zod';
import { pageFields } from '../../core/paging.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { opsProcedure } from '../../trpc.js';
import { moveBack, nudgeExpert } from './stuck-actions.js';
import { BOARD_STAGES, localDatabase, readStuckBoard } from './stuck-board.js';

const NUDGE_LIMIT: RateLimit = { name: 'onboarding.nudge', limit: 120, windowSeconds: 15 * 60 };
const MOVE_LIMIT: RateLimit = { name: 'onboarding.move_back', limit: 20, windowSeconds: 15 * 60 };

const applicationInput = z.strictObject({ applicationId: z.uuid().toLowerCase() });

/** The stuck board. Ops only: experts get a refusal before anything is read. */
export const boardProcedures = {
  /** Every application that is still moving, with why it is stuck and what ops can do. */
  stuckBoard: opsProcedure
    .input(
      z.strictObject({
        projectId: z.uuid().toLowerCase().optional(),
        stage: z.enum(BOARD_STAGES).optional(),
        minDays: z.number().int().min(0).max(3650).optional(),
        ...pageFields(50),
      }),
    )
    .query(({ ctx, input }) =>
      readStuckBoard(ctx.db, input, { canMoveBack: localDatabase(ctx.env) }),
    ),

  /** Emails the expert a reminder. Safe to repeat: one reminder per application, reason and day. */
  nudgeExpert: opsProcedure.input(applicationInput).mutation(async ({ ctx, input }) => {
    await consumeRateLimit(ctx, NUDGE_LIMIT, [ctx.user.id]);
    checkRequestDeadline(ctx.deadline);
    return nudgeExpert(ctx, input);
  }),

  /** Local demo database only: moves one application back one stage. Needs `confirm: true`. */
  moveBackOneStage: opsProcedure
    .input(applicationInput.extend({ confirm: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, MOVE_LIMIT, [ctx.user.id]);
      checkRequestDeadline(ctx.deadline);
      return moveBack(ctx, input);
    }),
};
