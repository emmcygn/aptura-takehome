import { defineJobs } from '../../core/registry/define-jobs.js';
import { f } from '../../core/registry/fields.js';

/** Background jobs this module handles; the code is in `handlers.ts`. */
export const jobs = defineJobs({
  /** Queued when work samples are added or a review changes. Recomputes the project's reviews. */
  'quality.recompute_review': { assignmentId: f.id() },
});
