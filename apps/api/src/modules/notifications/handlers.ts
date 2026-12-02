import { defineHandlers } from '../../core/jobs/handler.js';
import { dispatchAssessmentTimeout } from './assessment-timeout.js';
import { deliverEmail } from './deliver-email.js';
import { dispatchOfferEmail } from './offer-email.js';

/** Each rule reads the saved event and does nothing for other types, so they compose. */
export const handlers = defineHandlers({
  'notification.dispatch': async (payload, ctx) => {
    await dispatchAssessmentTimeout(payload, ctx);
    await dispatchOfferEmail(payload, ctx);
  },
  'email.send': deliverEmail,
});
