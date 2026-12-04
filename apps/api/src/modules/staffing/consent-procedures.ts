import { z } from 'zod';
import type { Context } from '../../context.js';
import type { ApplicationLifecycle } from '../../contracts/application-lifecycle.js';
import { AppError } from '../../core/errors/app-error.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { expertProcedure } from '../../trpc.js';
import { readMyConsents, reconfirmConsent, withdrawConsent } from './consent.js';

const CHANGE_LIMIT: RateLimit = {
  name: 'staffing.change_consent',
  limit: 60,
  windowSeconds: 15 * 60,
};

const reconfirmInput = z.strictObject({
  consentId: z.uuid(),
  requirementsRevision: z.int32().positive(),
  agreementHash: z.string().regex(/^[0-9a-f]{64}$/),
});

/** Every route, including the two that are off. Not connected: see `consentProcedures`. */
export function createConsentProcedures(
  lifecycleOf: (ctx: Pick<Context, 'seams'>) => ApplicationLifecycle,
) {
  return {
    /** The signed-in expert's project agreements, newest first. */
    myConsents: expertProcedure.query(({ ctx }) => readMyConsents(ctx.db, ctx.user.id)),

    withdrawConsent: expertProcedure
      .input(z.strictObject({ consentId: z.uuid() }))
      .mutation(async ({ ctx, input }) => {
        await consumeRateLimit(ctx, CHANGE_LIMIT, [ctx.user.id]);
        checkRequestDeadline(ctx.deadline);
        return withdrawConsent(ctx.db, { ...input, expertId: ctx.user.id });
      }),

    /** Send the `requirementsRevision` and `agreementHash` from the `agreeAgain` shown. */
    reconfirmConsent: expertProcedure.input(reconfirmInput).mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, CHANGE_LIMIT, [ctx.user.id]);
      checkRequestDeadline(ctx.deadline);
      return reconfirmConsent(ctx.db, lifecycleOf(ctx), { ...input, expertId: ctx.user.id });
    }),
  };
}

/*
 * Withdrawing consent and agreeing again are off. They refuse after the
 * sign-in, role and site checks, but before any input, rate limit, service or
 * database call. They go off together: after withdrawing, an expert could
 * never agree again. A 404 would look like lost access, so this isn't one.
 */
function refuseConsentChange(): void {
  throw new AppError({
    code: 'PRECONDITION_FAILED',
    reason: 'consent_changes_off',
    message:
      'Agreements cannot be changed here. experts@aptura.example is a demo placeholder and is not monitored.',
  });
}
const consentChangesOff = expertProcedure.use(({ next }) => {
  refuseConsentChange();
  return next();
});
function unreachable<Output>(): Promise<Output> {
  return Promise.reject(new Error('Consent changes are off'));
}

/** Project consent. Saved agreements can be read, but nothing offers to agree again. */
export const consentProcedures = {
  myConsents: expertProcedure.query(async ({ ctx }) =>
    (await readMyConsents(ctx.db, ctx.user.id)).map((consent) => ({
      ...consent,
      agreeAgain: null,
    })),
  ),
  withdrawConsent: consentChangesOff
    .input(z.strictObject({ consentId: z.uuid() }))
    .mutation(() => unreachable<{ status: 'withdrawn' }>()),
  reconfirmConsent: consentChangesOff
    .input(reconfirmInput)
    .mutation(() => unreachable<{ consentId: string }>()),
};
