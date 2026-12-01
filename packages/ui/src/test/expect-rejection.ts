/**
 * Runs `action` and returns the errors that nothing handled. Form does not hide rejections, so they
 * reach the app's error reporting. Vitest would otherwise fail the test because of them.
 */
export async function collectRejections(action: () => Promise<void>): Promise<unknown[]> {
  const errors: unknown[] = [];
  const collect = (error: unknown): void => {
    errors.push(error);
  };
  const original = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', collect);
  try {
    await action();
    // Node reports unhandled rejections after the current work finishes.
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off('unhandledRejection', collect);
    for (const listener of original) process.on('unhandledRejection', listener);
  }
  return errors;
}
