import { defineHandlers } from '../../core/jobs/handler.js';
import { reconcileAttempt } from './reconcile.js';

export const handlers = defineHandlers({
  'pipeline.reconcile_attempt': reconcileAttempt,
  // Acknowledge old requests without treating their events as attempt outcomes.
  'step.completed': () => Promise.resolve(),
});
