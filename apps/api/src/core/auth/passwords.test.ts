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
  const tasks = Array.from({ length: 17 }, () => withPasswordSlot(run));
  const overflow = withPasswordSlot(run);
  const ops = vi.fn(() => Promise.resolve(true));
  const reserved = withPasswordSlot(ops, undefined, 'ops');
  const settled = Promise.allSettled([...tasks, overflow, reserved]);
  try {
    expect(ops).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    await expect(overflow).rejects.toMatchObject({ reason: 'rate_limited' });
  } finally {
    release();
    await settled;
  }
  expect(run).toHaveBeenCalledTimes(17);
  await expect(withPasswordSlot(() => Promise.reject(new Error('failed')))).rejects.toThrow(
    'failed',
  );
  await expect(withPasswordSlot(() => Promise.resolve(true))).resolves.toBe(true);
});
