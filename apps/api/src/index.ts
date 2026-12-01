/*
 * What front-ends import. Types only: nothing here may exist at run time, or
 * server code ends up in the browser bundle (`boundaries.test.ts` checks this).
 */
export type { ApiErrorData } from './errors.js';
export type { AppRouter } from './router.js';
