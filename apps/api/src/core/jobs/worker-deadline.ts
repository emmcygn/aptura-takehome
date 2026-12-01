export class WorkerDeadlineError extends Error {
  constructor() {
    super('worker operation exceeded its deadline');
    this.name = 'WorkerDeadlineError';
  }
}

/** A hard deadline for an operation that has stopped returning control. */
export async function withWorkerDeadline<T>(
  ms: number,
  work: (deadline: AbortSignal) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => work(stop.signal)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new WorkerDeadlineError();
          stop.abort(error);
          reject(error);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
