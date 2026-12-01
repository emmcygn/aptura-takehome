import { defineJobs } from '../../core/registry/define-jobs.js';
import { f } from '../../core/registry/fields.js';

/** Background jobs this module handles; the code is in `handlers.ts`. */
export const jobs = defineJobs({
  /** Queued by `recordEvent` for every event. */
  'notification.dispatch': { eventId: f.id() },
});
