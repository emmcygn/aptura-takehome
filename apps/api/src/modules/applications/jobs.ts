import { defineJobs } from '../../core/registry/define-jobs.js';
import { f } from '../../core/registry/fields.js';

/** Background jobs this module handles; the code is in `handlers.ts`. */
export const jobs = defineJobs({
  /** Legacy wire registration kept for draining previously queued work. */
  'step.completed': { eventId: f.id() },
});
