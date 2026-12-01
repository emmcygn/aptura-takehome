import type { StepRunner } from '@aptura/ports';
import { AppError } from '../../core/errors/app-error.js';
import type { SeamDeps } from '../../seams.js';

const KINDS = ['assessment', 'project_test'] as const;

/** Open the existing Start route. Following the link does not create an attempt. */
export function createAssessmentRunners({ env }: SeamDeps): StepRunner[] {
  if (env.NODE_ENV === 'production') return [];
  return KINDS.map((kind) => ({
    kind,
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
        url: new URL(`/assessments/start/step/${applicationStepId}`, env.EXPERT_APP_URL).href,
      });
    },
  }));
}
