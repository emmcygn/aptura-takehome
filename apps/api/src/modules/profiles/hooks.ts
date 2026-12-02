import type { ModuleHooks } from '../../core/hooks.js';
import { addDemoTerms } from './demo.js';

export const hooks: ModuleHooks = {
  demo: [
    {
      name: 'profiles.demo_terms',
      bind: () => ({ afterCoreSeed: ({ db }) => addDemoTerms(db) }),
    },
  ],
};
