import { defineHandlers } from '../../core/jobs/handler.js';

export const handlers = defineHandlers({
  // The temporary runner now commits the pass itself. Acknowledge any legacy
  // message without replaying an event as state. Keep through the replay window.
  'step.completed': () => Promise.resolve(),
});
