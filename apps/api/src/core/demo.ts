import { isApprovedDemo, type DemoEnv } from '@aptura/config';
import { inApprovedDemo } from '@aptura/ports';

/**
 * True outside production, or for the checked AWS demo (`DEMO_DEPLOYMENT_ID`).
 * Practice quizzes, the fake provider pages and demo data use this. Production
 * without the demo ID still refuses them all.
 */
export function demoAllowed(env: DemoEnv): boolean {
  return env.NODE_ENV !== 'production' || isApprovedDemo(env);
}

/** Lets a built-in fake run in the checked demo. Elsewhere it changes nothing. */
export function runAsDemo<T>(env: DemoEnv, work: () => T): T {
  return env.NODE_ENV === 'production' ? inApprovedDemo(env, work) : work();
}

/** The hosted demo seed runs only on the checked demo, never locally or in production. */
export function assertDemoSeedAllowed(env: DemoEnv): void {
  if (env.NODE_ENV !== 'production' || !isApprovedDemo(env)) {
    throw new Error('The demo seed runs only on the approved AWS demo');
  }
}
