import { AppError } from '../errors/app-error.js';

/** Before starting a new operation or committing a staged write. */
export function checkRequestDeadline(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new AppError({
      code: 'TIMEOUT',
      reason: 'request_timeout',
      message: 'The request took too long. Please try again.',
    });
  }
}
