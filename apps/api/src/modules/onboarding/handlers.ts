import { defineHandlers } from '../../core/jobs/handler.js';
import { cleanUpOperation } from './cleanup.js';

/** One handler for every job in `jobs.ts`. Runs in the worker: no HTTP or tRPC imports. */
export const handlers = defineHandlers({
  'pipeline.cleanup_provider': cleanUpOperation,
});
