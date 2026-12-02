import type { ModuleHooks } from '../../core/hooks.js';
import { ATTEMPT_RECOVERY_SCHEDULE, recoverAttempts } from './recovery.js';

export const hooks: ModuleHooks = {
  recovery: [
    {
      ...ATTEMPT_RECOVERY_SCHEDULE,
      bind: ({ seams }) => recoverAttempts(seams.assessmentAccess),
    },
  ],
};
