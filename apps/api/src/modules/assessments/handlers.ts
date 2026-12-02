import { defineHandlers } from '../../core/jobs/handler.js';
import { handleMarkAttempt } from './mark-attempt.js';

/** One handler for every job in `jobs.ts`. Runs in the worker: no HTTP or tRPC imports. */
export const handlers = defineHandlers({
  'assessment.mark_attempt': handleMarkAttempt,
});
