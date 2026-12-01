import type { ModuleHooks } from '../../core/hooks.js';

export const hooks: ModuleHooks = {
  demo: [
    {
      name: 'experts.demo_cv',
      bind: ({ readCoreDemoCvs }) => ({ cvContents: readCoreDemoCvs }),
    },
  ],
};
