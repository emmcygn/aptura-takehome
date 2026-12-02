import { defineJobs } from '../../core/registry/define-jobs.js';
import { f } from '../../core/registry/fields.js';

declare module '@aptura/ports' {
  interface JobPayloads {
    'assessment.mark_attempt': { attemptId: string; generation: number; tryNumber: number };
  }
}

/** Background jobs this module handles; the code is in `handlers.ts`. */
export const jobs = defineJobs({
  'assessment.mark_attempt': {
    attemptId: f.id(),
    generation: f.number(),
    tryNumber: f.number(),
  },
});
