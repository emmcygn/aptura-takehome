import type { Env } from '@aptura/config';
import type { Db, Tx } from '@aptura/db';
import type { Ports } from '@aptura/ports';
import type { Seams } from '../../seams.js';
import type { AppLogger } from '../logger.js';
import type { JobPayload, RegisteredJob } from './outbox.js';

export interface JobContext {
  db: Db;
  ports: Omit<Ports, 'queue' | 'dedupe'>;
  env: Env;
  log: AppLogger;
  /** What one strand offers another, as in procedures. */
  seams: Seams;
  /** The same for every delivery of this job. */
  jobId: string;
  /** 1 for the first delivery of a message. */
  attempt: number;
  /** `applyOnce` for this job. `effect` names the change, e.g. `profile.write`. */
  applyOnce(
    effect: string,
    change: (tx: Tx) => Promise<void>,
    prepare?: (tx: Tx) => Promise<boolean>,
  ): Promise<boolean>;
}

/**
 * Jobs can be delivered more than once, so make database changes through
 * `ctx.applyOnce` and make everything else safe to repeat. Throwing has the
 * queue deliver the job again, and after 5 tries move it to the dead-letter
 * queue. Return normally when there is nothing left to do.
 */
export type Handlers = {
  [Name in RegisteredJob]?: (payload: JobPayload<Name>, ctx: JobContext) => Promise<void>;
};

export function defineHandlers(handlers: Handlers): Handlers {
  return handlers;
}
