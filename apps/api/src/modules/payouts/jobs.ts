import { defineJobs } from '../../core/registry/define-jobs.js';
import { f } from '../../core/registry/fields.js';

/** Background jobs this module handles; the code is in `handlers.ts`. */
export const jobs = defineJobs({
  /** Sends one payout attempt to the provider. Repeat-safe: provider keys include the attempt. */
  'payouts.send_payout': { payoutId: f.id(), attempt: f.number() },
  /** Reads a processing payment until the bank settles it. */
  'payouts.check_payout': { payoutId: f.id(), attempt: f.number(), check: f.number() },
  /** One approved work item of a bulk batch. Repeat-safe: the item's work ref bills once. */
  'payouts.bulk_pay': {
    assignmentId: f.id(),
    workItemId: f.id(),
    opsId: f.id(),
    batchId: f.id(),
    quantity: f.number(),
  },
});
