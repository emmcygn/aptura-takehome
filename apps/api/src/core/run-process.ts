import { loadEnv, type Env } from '@aptura/config';
import type { AppLogger } from './logger.js';

/** ECS kills the container 120 seconds after SIGTERM. Leave time to log. */
const SHUTDOWN_TIMEOUT_MS = 110_000;

/** Loads the environment, or explains what is wrong with it and exits. */
export function loadEnvOrExit(): Env {
  try {
    return loadEnv();
  } catch (error) {
    // This message names variables and never holds their values.
    console.error(error instanceof Error ? error.message : 'Invalid environment configuration');
    process.exit(1);
  }
}

/**
 * On SIGTERM or SIGINT, runs `close` and exits: 0 when it finishes, 1 when it
 * fails or takes too long. Also makes a crash log safely: Node's own report
 * prints the error's message, which may quote data.
 */
export function handleProcessEvents(log: AppLogger, close: () => Promise<void>): void {
  let closing = false;
  const shutDown = (signal: NodeJS.Signals): void => {
    if (closing) return;
    closing = true;
    log.info({ signal }, 'shutting down');
    setTimeout(() => {
      log.fatal('shutdown took too long');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
    close().then(
      () => {
        log.info('shut down');
        process.exit(0);
      },
      (error: unknown) => {
        log.fatal({ err: error }, 'shutdown failed');
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', shutDown);
  process.on('SIGINT', shutDown);

  const crash = (error: unknown): void => {
    log.fatal({ err: error }, 'crashed');
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
}
