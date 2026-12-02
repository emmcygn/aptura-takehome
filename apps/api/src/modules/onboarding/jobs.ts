import { defineJobs } from '../../core/registry/define-jobs.js';
import { f } from '../../core/registry/fields.js';

declare module '@aptura/ports' {
  interface JobPayloads {
    'pipeline.cleanup_provider': { operationId: string };
  }
}

/** Background jobs this module handles; the code is in `handlers.ts`. */
export const jobs = defineJobs({
  /** Removes what a provider still holds for work that has ended. */
  'pipeline.cleanup_provider': { operationId: f.id() },
});
