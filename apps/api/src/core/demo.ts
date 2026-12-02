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

/**
 * Builds a built-in fake that the API makes itself (not through the ports
 * container) and runs every one of its calls inside the demo check, exactly as
 * the container does for its fakes. Use this for every fake the API builds, so
 * none of them throws `FakeInProductionError` on the approved AWS demo, where
 * `NODE_ENV` is `production`. Real production still refuses.
 */
export function demoFake<T extends object>(env: DemoEnv, build: () => T): T {
  const port = runAsDemo(env, build);
  return new Proxy(port, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown =>
        runAsDemo(env, () => Reflect.apply(value, target, args));
    },
  });
}

/** The hosted demo seed runs only on the checked demo, never locally or in production. */
export function assertDemoSeedAllowed(env: DemoEnv): void {
  if (env.NODE_ENV !== 'production' || !isApprovedDemo(env)) {
    throw new Error('The demo seed runs only on the approved AWS demo');
  }
}
