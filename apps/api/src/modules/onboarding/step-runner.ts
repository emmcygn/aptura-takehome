import type { StepRunner } from '@aptura/ports';
import type { SeamDeps } from '../../seams.js';

/** The runners for `identity` and `contract` steps. Strand 1 adds them here. */
export function createOnboardingRunners(_deps: SeamDeps): StepRunner[] {
  return [];
}
