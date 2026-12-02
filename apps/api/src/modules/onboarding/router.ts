import { readOnboardingStatus } from '../../core/pipeline/onboarding-status.js';
import { expertProcedure, router } from '../../trpc.js';
import { boardProcedures } from './board-procedures.js';
import { offerProcedures } from './offer-procedures.js';
import { providerProcedures } from './provider-procedures.js';

/** Strand 1: offers, identity checks, contracts, and the guided setup's progress. */
export const onboardingRouter = router({
  ...boardProcedures,
  ...offerProcedures,
  ...providerProcedures,

  /**
   * Whether the signed-in expert has a CV and the setup details. The server decides, so the
   * `/welcome` redirect and the Home banner can't be talked out of it by the page.
   */
  status: expertProcedure.query(({ ctx }) => readOnboardingStatus(ctx.db, ctx.user.id)),
});
