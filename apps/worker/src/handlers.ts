/*
 * The code that runs each job lives in its module, in
 * `apps/api/src/modules/<module>/handlers.ts`. `buildJobHandlers` collects
 * them all, so nothing needs to change here to add one.
 */
export { buildJobHandlers } from '@aptura/api/worker';
