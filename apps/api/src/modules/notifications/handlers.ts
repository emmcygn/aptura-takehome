import { defineHandlers } from '../../core/jobs/handler.js';
import { dispatchAssessmentTimeout } from './assessment-timeout.js';

/** Assessment timeouts use the saved submission. Other rules are composed by their owner. */
export const handlers = defineHandlers({
  'notification.dispatch': dispatchAssessmentTimeout,
});
