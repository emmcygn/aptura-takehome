import { defineHandlers } from '../../core/jobs/handler.js';
import { bulkPayOne } from './bulk.js';
import { checkPayout, sendPayout } from './payouts.js';

/** One handler for every job in `jobs.ts`. Runs in the worker: no HTTP or tRPC imports. */
export const handlers = defineHandlers({
  'payouts.send_payout': (payload, ctx) => sendPayout(payload, ctx),
  'payouts.check_payout': (payload, ctx) => checkPayout(payload, ctx),
  'payouts.bulk_pay': (payload, ctx) => bulkPayOne(payload, ctx),
});
