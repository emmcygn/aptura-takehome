import { defineJobs } from '../../core/registry/define-jobs.js';
import { f } from '../../core/registry/fields.js';

/** Background jobs this module handles; the code is in `handlers.ts`. */
export const jobs = defineJobs({
  /** Strand 1 queues this when an expert's CV has been uploaded. */
  'profile.parse': { expertId: f.id(), fileId: f.id() },
});
