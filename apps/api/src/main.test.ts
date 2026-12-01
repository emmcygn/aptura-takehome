import { expect, it, vi } from 'vitest';

it('lets a startup probe settle before retrying and listens after the database recovers', async () => {
  vi.useFakeTimers();
  let failProbe!: (error: Error) => void;
  const unavailable = new Promise<never>((_resolve, reject) => {
    failProbe = reject;
  });
  let retry!: () => void;
  const delay = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        retry = resolve;
      }),
  );
  const execute = vi
    .fn()
    .mockReturnValueOnce(unavailable)
    .mockResolvedValue([{ compatible: true }]);
  const listen = vi.fn(async () => {});
  vi.doMock('node:timers/promises', () => ({ setTimeout: delay }));
  vi.doMock('./core/run-process.js', () => ({
    createProcessDeps: (_service: string, create: () => unknown) => create(),
    handleProcessEvents: () => {},
    loadEnvOrExit: () => ({ NODE_ENV: 'test', API_URL: 'http://localhost:4000' }),
  }));
  vi.doMock('./deps.js', () => ({
    createDeps: () => ({ db: { execute }, log: { info: vi.fn() } }),
  }));
  vi.doMock('./server.js', () => ({ buildServer: () => ({ listen }) }));
  try {
    await import('./main.js');
    await vi.advanceTimersByTimeAsync(2_001);
    expect(execute).toHaveBeenCalledOnce();
    expect(listen).not.toHaveBeenCalled();
    expect(delay).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(4_999);
    failProbe(new Error('silent connection closed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(delay).toHaveBeenCalledOnce();
    retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(listen).toHaveBeenCalledWith({ host: 'localhost', port: 4000 });
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.doUnmock('node:timers/promises');
    vi.doUnmock('./core/run-process.js');
    vi.doUnmock('./deps.js');
    vi.doUnmock('./server.js');
  }
});
