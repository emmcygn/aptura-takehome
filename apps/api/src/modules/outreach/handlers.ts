import { defineHandlers } from '../../core/jobs/handler.js';
import { runDedupToEnd } from './demo.js';
import { importIntakeRecord } from './intake/importer.js';
import { deliverEmail } from './outreach.js';

/** One handler for every job in `jobs.ts`. Runs in the worker: no HTTP or tRPC imports. */
export const handlers = defineHandlers({
  'outreach.resolve_identities': async (_payload, ctx) => {
    const totals = await runDedupToEnd(ctx.db, 10);
    ctx.log.info(totals, 'identities resolved');
  },
  'outreach.deliver_email': (payload, ctx) => deliverEmail(payload, ctx),
  'outreach.import_intake_record': async ({ intakeRecordId }, ctx) => {
    const outcome = await importIntakeRecord(ctx.db, intakeRecordId);
    ctx.log.info({ outcome }, 'intake record imported');
  },
});
