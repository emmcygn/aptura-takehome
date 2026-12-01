import { sql } from 'drizzle-orm';
import type { AppDeps } from '../../deps.js';

/** Below the load balancer's 5 second health check timeout. */
const TIMEOUT_MS = 2_000;

export interface Readiness {
  ready: boolean;
  checks: { database: boolean; queue: boolean };
}

/** Whether the database and the queue can be reached. */
export async function checkReadiness(deps: AppDeps, timeoutMs = TIMEOUT_MS): Promise<Readiness> {
  const check = async (name: string, work: () => Promise<unknown>): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
    });
    try {
      await Promise.race([work(), timeout]);
      return true;
    } catch (error) {
      deps.log.warn({ err: error, check: name }, 'readiness check failed');
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
  const [database, queue] = await Promise.all([
    check('database', async () => deps.db.execute(sql`SELECT 1`)),
    check('queue', () => deps.ports.queue.ping()),
  ]);
  return { ready: database && queue, checks: { database, queue } };
}
