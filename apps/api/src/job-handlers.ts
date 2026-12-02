import { ExpertErasedError } from '@aptura/db';
import { validJobId, type JobHandlers, type JobMeta } from '@aptura/ports';
import { withWorkerDeadline, WorkerDeadlineError } from './core/jobs/worker-deadline.js';
import { describeError, errorLabel, findDatabaseError } from './core/errors/describe-error.js';
import { checkDelivery, finishDelivery, finishObsoleteDelivery } from './core/jobs/delivery.js';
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
import { handlers as outreach } from './modules/outreach/handlers.js';
import { handlers as payouts } from './modules/payouts/handlers.js';
import { handlers as profiles } from './modules/profiles/handlers.js';
import { handlers as projects } from './modules/projects/handlers.js';
import { handlers as quality } from './modules/quality/handlers.js';
import { handlers as search } from './modules/search/handlers.js';
import { handlers as staffing } from './modules/staffing/handlers.js';
import { jobRegistry, moduleJobs } from './registry.js';

/** Every module is already here: add handlers in the module's own `handlers.ts`. */
const moduleHandlers = {
  applications,
  assessments,
  experts,
  integrity,
  jobs,
  matching,
  notifications,
  onboarding,
  outreach,
  payouts,
  profiles,
  projects,
  quality,
  search,
  staffing,
} satisfies Record<keyof typeof moduleJobs, Handlers>;

function ownedHandlers(): Handlers[] {
  return (Object.keys(moduleHandlers) as (keyof typeof moduleJobs)[]).map((owner) => {
    const owned = moduleHandlers[owner];
    if (Object.keys(owned).some((name) => !Object.hasOwn(moduleJobs[owner], name))) {
      throw new Error(`unexpected job handler in module ${owner}`);
    }
    return owned;
  });
}

/** A handler whose payload type was erased; `buildJobHandlers` checks the payload first. */
type AnyHandler = (payload: Record<string, unknown>, ctx: JobContext) => Promise<void>;

/** The error handed back to the queue adapter, with only safe diagnostics. */
class JobDeliveryError extends Error {
  constructor(error: unknown) {
    super(`job failed: ${errorLabel(error)}`, { cause: describeError(error) });
  }
}

/**
 * The handlers to give `queue.consume`. Throws at start-up, not when the first
 * job arrives, if a registered job has no handler or two.
 */
export function buildJobHandlers(
  deps: AppDeps,
  parts: readonly Handlers[] = ownedHandlers(),
  onStall?: (error: WorkerDeadlineError) => void,
): JobHandlers {
  const handlers = mergeUnique('handler for job', parts as readonly Record<string, AnyHandler>[]);
  const wrapped: Record<string, (payload: unknown, meta: JobMeta) => Promise<void>> = {};

  for (const [name, definition] of jobRegistry) {
    const handler = handlers.get(name);
    if (handler === undefined) throw new Error(`job "${name}" has no handler`);

    wrapped[name] = async (payload, meta) => {
      if (!validJobId(meta.jobId)) throw new Error('job failed: InvalidPayloadError');
      const deliver = (deadline?: AbortSignal) =>
        runWithRequestId(`job:${meta.jobId}`, async () => {
          const started = performance.now();
          const log = deps.log.child({ job: name, jobId: meta.jobId, attempt: meta.attempt });
          const durationMs = () => Math.round(performance.now() - started);
          try {
            const parsed = parsePayload(name, definition.schema, payload);
            if (!(await checkDelivery(deps.db, meta.jobId, name, parsed))) return;
            deadline?.throwIfAborted();
            const { blob, llm, embedding, identity, esign, transcription, email } = deps.ports;
            let obsolete = false;
            try {
              await handler(parsed, {
                env: deps.env,
                db: deps.db,
                seams: deps.seams,
                ports: { blob, llm, embedding, identity, esign, transcription, email },
                log,
                jobId: meta.jobId,
                attempt: meta.attempt,
                applyOnce: async (effect, change, prepare) => {
                  deadline?.throwIfAborted();
                  return applyOnce(
                    deps.db,
                    { jobId: meta.jobId, effect: `${name}/${effect}` },
                    change,
                    prepare,
                  );
                },
              });
            } catch (error) {
              const dbError = findDatabaseError(error);
              if (
                !(error instanceof ExpertErasedError) &&
                !(
                  dbError?.sqlState === '23001' &&
                  dbError.constraint === 'expert_personal_data_erased'
                )
              )
                throw error;
              obsolete = true;
            }
            deadline?.throwIfAborted();
            if (obsolete) {
              await finishObsoleteDelivery(deps.db, meta.jobId);
              log.info({ durationMs: durationMs() }, 'job obsolete: expert erased');
            } else {
              await finishDelivery(deps.db, meta.jobId);
              log.info({ durationMs: durationMs() }, 'job done');
            }
          } catch (error) {
            log.error({ err: error, durationMs: durationMs() }, 'job failed');
            // Reject so the queue redelivers and eventually applies its redrive policy.
            throw new JobDeliveryError(error);
          }
        });
      if (onStall === undefined) return deliver();
      try {
        await withWorkerDeadline(60_000, deliver);
      } catch (error) {
        if (error instanceof WorkerDeadlineError) onStall(error);
        throw error;
      }
    };
  }
  for (const name of handlers.keys()) {
    if (!jobRegistry.has(name)) throw new Error('handler for unregistered job');
  }
  return wrapped as JobHandlers;
}
