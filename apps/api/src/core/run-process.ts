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

const STARTUP_SETTINGS = [
  'DATABASE_URL',
  'SQS_QUEUE_URL',
  'S3_BUCKET',
  'SMTP_URL',
  'IDENTITY_PROVIDER',
  'ESIGN_PROVIDER',
  'LLM_PROVIDER',
  'EMBEDDING_PROVIDER',
  'TRANSCRIPTION_PROVIDER',
] as const;

/** Gives the process a fixed startup error even if a provider quotes its configuration. */
export function createProcessDeps<T>(service: 'api' | 'worker', create: () => T): T {
  try {
    return create();
  } catch (error) {
    const setting = STARTUP_SETTINGS.find((name) => error instanceof Error && error.name === name);
    const detail = setting === undefined ? '' : ` for ${setting}`;
    console.error(`${service} startup failed: Dependency initialization failed${detail}`);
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
    Promise.resolve()
      .then(close)
      .then(
        () => {
          log.info('shut down');
          process.exit(0);
        },
        () => {
          log.fatal('shutdown failed');
          process.exit(1);
        },
      );
  };
  process.on('SIGTERM', shutDown);
  process.on('SIGINT', shutDown);

  const crash = (): void => {
    log.fatal('crashed');
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
}
