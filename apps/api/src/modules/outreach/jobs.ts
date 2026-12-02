import { defineJobs } from '../../core/registry/define-jobs.js';
import { f } from '../../core/registry/fields.js';

/** Background jobs this module handles; the code is in `handlers.ts`. */
export const jobs = defineJobs({
  /** Compares unchecked prospects with everyone else and merges or queues pairs. Repeat-safe. */
  'outreach.resolve_identities': { requestedAt: f.date() },
  /** Sends one outreach email. Never sends twice, even on redelivery. */
  'outreach.deliver_email': { enrollmentId: f.id() },
  /** Imports one record the intake gateway accepted, then queues the dedup job. Repeat-safe. */
  'outreach.import_intake_record': { intakeRecordId: f.id() },
});
