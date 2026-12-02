import type { ModuleHooks } from '../../core/hooks.js';
import { addDemoEvergreenJobs } from './demo.js';

export const hooks: ModuleHooks = {
  demo: [
    {
      name: 'jobs.demo_evergreen',
      bind: () => ({ afterCoreSeed: ({ db }) => addDemoEvergreenJobs(db) }),
    },
  ],
};
