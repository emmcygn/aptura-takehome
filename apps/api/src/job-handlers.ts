import type { JobHandlers, JobMeta } from '@aptura/ports';
import { errorLabel } from './core/errors/describe-error.js';
import { applyOnce } from './core/jobs/apply-once.js';
import type { Handlers, JobContext } from './core/jobs/handler.js';
import { mergeUnique } from './core/registry/merge.js';
import { parsePayload } from './core/registry/fields.js';
import { runWithRequestId } from './core/request-context.js';
import type { AppDeps } from './deps.js';
import { handlers as applications } from './modules/applications/handlers.js';
import { handlers as assessments } from './modules/assessments/handlers.js';
import { handlers as experts } from './modules/experts/handlers.js';
import { handlers as integrity } from './modules/integrity/handlers.js';
import { handlers as jobs } from './modules/jobs/handlers.js';
import { handlers as matching } from './modules/matching/handlers.js';
import { handlers as notifications } from './modules/notifications/handlers.js';
import { handlers as onboarding } from './modules/onboarding/handlers.js';
import { handlers as profiles } from './modules/profiles/handlers.js';
import { handlers as projects } from './modules/projects/handlers.js';
import { handlers as search } from './modules/search/handlers.js';
import { handlers as staffing } from './modules/staffing/handlers.js';
import { jobRegistry } from './registry.js';

/** Every module is already here: add handlers in the module's own `handlers.ts`. */
const moduleHandlers: readonly Handlers[] = [
  applications,
  assessments,
  experts,
  integrity,
  jobs,
  matching,
  notifications,
  onboarding,
  profiles,
  projects,
  search,
  staffing,
];

/** A handler whose payload type was erased; `buildJobHandlers` checks the payload first. */
type AnyHandler = (payload: Record<string, unknown>, ctx: JobContext) => Promise<void>;

/**
 * The handlers to give `queue.consume`. Throws at start-up, not when the first
 * job arrives, if a registered job has no handler or two.
 */
export function buildJobHandlers(
  deps: AppDeps,
  parts: readonly Handlers[] = moduleHandlers,
): JobHandlers {
  const handlers = mergeUnique('handler for job', parts as readonly Record<string, AnyHandler>[]);
  const wrapped: Record<string, (payload: unknown, meta: JobMeta) => Promise<void>> = {};

  for (const [name, definition] of jobRegistry) {
    const handler = handlers.get(name);
    if (handler === undefined) throw new Error(`job "${name}" has no handler`);

    wrapped[name] = (payload, meta) =>
      runWithRequestId(`job:${meta.jobId}`, async () => {
        const started = performance.now();
        const log = deps.log.child({ job: name, jobId: meta.jobId, attempt: meta.attempt });
        const durationMs = () => Math.round(performance.now() - started);
        try {
          await handler(parsePayload(name, definition.schema, payload), {
            ...deps,
            log,
            jobId: meta.jobId,
            attempt: meta.attempt,
            applyOnce: (effect, change) =>
              applyOnce(deps.db, { jobId: meta.jobId, effect: `${name}/${effect}` }, change),
          });
          log.info({ durationMs: durationMs() }, 'job done');
        } catch (error) {
          log.error({ err: error, durationMs: durationMs() }, 'job failed');
          // Throwing makes the queue deliver the job again. The queue logs the
          // message of what it catches (never the cause), and the original
          // message may quote data.
          throw new Error(`job failed: ${errorLabel(error)}`, { cause: error });
        }
      });
  }
  return wrapped as JobHandlers;
}
