import { defineJobs } from '../../core/registry/define-jobs.js';
import { f } from '../../core/registry/fields.js';

/** Background jobs this module handles; the code is in `handlers.ts`. */
export const jobs = defineJobs({
  /** Queued by `reportStepCompleted`: tells the step engine a step has a result. */
  'step.completed': { eventId: f.id() },
});
