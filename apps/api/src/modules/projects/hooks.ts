import type { ModuleHooks } from '../../core/hooks.js';
import { addDemoProject } from './demo.js';

export const hooks: ModuleHooks = {
  demo: [
    {
      name: 'projects.demo_project',
      bind: () => ({ afterCoreSeed: ({ db }) => addDemoProject(db) }),
    },
  ],
};
