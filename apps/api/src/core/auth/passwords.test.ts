import { expect, it, vi } from 'vitest';
import { verifyPassword, withPasswordSlot } from './passwords.js';

it('treats malformed stored hashes as invalid credentials', async () => {
  await expect(verifyPassword('$argon2id$invalid', 'test password')).resolves.toBe(false);
});

it('bounds running and queued password work and recovers after rejection', async () => {
  let release: () => void = () => {
    throw new Error('barrier not initialized');
  };
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = vi.fn(() => gate);
  const tasks = Array.from({ length: 34 }, () => withPasswordSlot(run));
  await expect(withPasswordSlot(run)).rejects.toMatchObject({ reason: 'rate_limited' });
  expect(run).toHaveBeenCalledTimes(2);
  release();
  await Promise.all(tasks);
  expect(run).toHaveBeenCalledTimes(34);
  await expect(withPasswordSlot(() => Promise.reject(new Error('failed')))).rejects.toThrow(
    'failed',
  );
  await expect(withPasswordSlot(() => Promise.resolve(true))).resolves.toBe(true);
});
