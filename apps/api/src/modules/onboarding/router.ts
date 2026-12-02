import { router } from '../../trpc.js';
import { boardProcedures } from './board-procedures.js';
import { offerProcedures } from './offer-procedures.js';
import { providerProcedures } from './provider-procedures.js';

/** Strand 1: offers, identity checks, contracts. */
export const onboardingRouter = router({
  ...boardProcedures,
  ...offerProcedures,
  ...providerProcedures,
});
