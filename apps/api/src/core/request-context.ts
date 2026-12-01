import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<{
  requestId: string;
  isProcedure?: (path: string) => boolean;
}>();

/**
 * Runs `work` as part of a request or job. Events and jobs recorded inside it
 * carry its id, so they can be matched with the logs.
 */
export function runWithRequestId<T>(
  requestId: string,
  work: () => T,
  isProcedure = storage.getStore()?.isProcedure,
): T {
  return storage.run({ requestId, ...(isProcedure === undefined ? {} : { isProcedure }) }, work);
}

export function registeredRequestProcedure(path: string | undefined): string | undefined {
  return path !== undefined && storage.getStore()?.isProcedure?.(path) === true ? path : undefined;
}

export function currentRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}
