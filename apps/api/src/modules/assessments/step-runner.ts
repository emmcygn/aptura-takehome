import type { StepRunner } from '@aptura/ports';
import { AppError } from '../../core/errors/app-error.js';
import type { SeamDeps } from '../../seams.js';
import { startPathOf } from './views.js';

/**
 * Opens the Start page. Following the link does not create an attempt. Only
 * `assessment` steps have a runner. Project tests aren't built yet.
 */
export function createAssessmentRunners({ env }: SeamDeps): StepRunner[] {
  return [
    {
      kind: 'assessment',
      start({ applicationStepId }) {
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(applicationStepId)) {
          return Promise.reject(
            new AppError({
              code: 'NOT_FOUND',
              reason: 'step_not_found',
              message: 'This step does not exist.',
            }),
          );
        }
        return Promise.resolve({
          url: new URL(startPathOf(applicationStepId), env.EXPERT_APP_URL).href,
        });
      },
    },
  ];
}
