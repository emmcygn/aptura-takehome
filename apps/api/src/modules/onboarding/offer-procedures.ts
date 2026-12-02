import type { Context } from '../../context.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { expertProcedure, opsProcedure } from '../../trpc.js';
import { applicationInputSchema, respondToOfferSchema, sendOfferSchema } from './offer-schemas.js';
import {
  readMyOffers,
  readOfferDefaults,
  readOfferTarget,
  respondToOffer,
  sendOffer,
  type OfferServices,
} from './offers.js';

const OPS_LIMIT: RateLimit = {
  name: 'onboarding.change_offer',
  limit: 300,
  windowSeconds: 15 * 60,
};
const EXPERT_LIMIT: RateLimit = {
  name: 'onboarding.respond_to_offer',
  limit: 60,
  windowSeconds: 15 * 60,
};

async function beforeChange(
  ctx: Pick<Context, 'db' | 'env' | 'deadline'>,
  limit: RateLimit,
  userId: string,
): Promise<void> {
  await consumeRateLimit(ctx, limit, [userId]);
  checkRequestDeadline(ctx.deadline);
}

/** Offers can't be withdrawn or replaced, so there are no routes for that. */
export function createOfferProcedures(servicesOf: (ctx: Pick<Context, 'seams'>) => OfferServices) {
  return {
    /**
     * What to start the offer form with, and who and what the offer is for.
     * The pay only comes from the application's own listing.
     */
    offerDefaults: opsProcedure.input(applicationInputSchema).query(async ({ ctx, input }) => ({
      ...(await readOfferTarget(ctx.db, input.applicationId)),
      ...(await readOfferDefaults(ctx.db, input.applicationId)),
    })),

    /** Sends the only offer. Safe to repeat with exactly the same input. */
    sendOffer: opsProcedure.input(sendOfferSchema).mutation(async ({ ctx, input }) => {
      await beforeChange(ctx, OPS_LIMIT, ctx.user.id);
      return sendOffer(ctx.db, servicesOf(ctx), { ...input, opsId: ctx.user.id });
    }),

    /** The signed-in expert's offers, newest first. */
    myOffers: expertProcedure.query(({ ctx }) =>
      readMyOffers(ctx.db, servicesOf(ctx).agreements, ctx.user.id),
    ),

    /**
     * Send the `requirementsRevision` from the offer's `agreement`. Accepting
     * also needs its `agreementHash`. Declining does not. Safe to repeat.
     */
    respondToOffer: expertProcedure.input(respondToOfferSchema).mutation(async ({ ctx, input }) => {
      await beforeChange(ctx, EXPERT_LIMIT, ctx.user.id);
      return respondToOffer(ctx.db, servicesOf(ctx), { ...input, expertId: ctx.user.id });
    }),
  };
}

export const offerProcedures = createOfferProcedures(({ seams }) => ({
  lifecycle: seams.applicationLifecycle,
  agreements: seams.projectAgreements,
  termsChanged: seams.offerTermsChanged,
}));
