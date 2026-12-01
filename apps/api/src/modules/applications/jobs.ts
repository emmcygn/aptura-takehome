import { defineJobs } from '../../core/registry/define-jobs.js';
import { f } from '../../core/registry/fields.js';

declare module '@aptura/ports' {
  interface JobPayloads {
    'step.completed': { eventId: string };
    'pipeline.reconcile_attempt': { attemptId: string };
  }
}

export const jobs = defineJobs({
  /** Existing deliveries are acknowledged without writing state. */
  'step.completed': { eventId: f.id() },
  'pipeline.reconcile_attempt': { attemptId: f.id() },
});
