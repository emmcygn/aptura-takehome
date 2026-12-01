import { defineHandlers } from '../../core/jobs/handler.js';

/** One handler for every job in `jobs.ts`. Runs in the worker: no HTTP or tRPC imports. */
export const handlers = defineHandlers({
  /** STUB(strand-3): sends nothing. Every event gets one of these jobs. */
  'notification.dispatch': () => Promise.resolve(),
});
