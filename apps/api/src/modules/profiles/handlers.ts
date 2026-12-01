import { defineHandlers } from '../../core/jobs/handler.js';

/** Complete legacy deliveries without writing fabricated profile facts. */
export const handlers = defineHandlers({
  'profile.parse': () => Promise.resolve(),
});
