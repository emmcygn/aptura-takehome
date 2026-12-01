import { randomUUID } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { checkRequestDeadline } from '../http/deadline.js';
import type { Site } from '../http/site.js';
import { AppError } from '../errors/app-error.js';

// Hold a slot for admission, lookup and Argon2. A burst can neither queue
// unlimited verification work nor allocate rate-limit rows from the overflow.
const PASSWORD_QUEUE_LIMIT = 16;
const slots: Record<Site, { occupied: boolean; waiting: (() => void)[] }> = {
  expert: { occupied: false, waiting: [] },
  ops: { occupied: false, waiting: [] },
};

export async function withPasswordSlot<T>(
  work: () => Promise<T>,
  signal?: AbortSignal,
  site: Site = 'expert',
): Promise<T> {
  const slot = slots[site];
  const { waiting } = slot;
  checkRequestDeadline(signal);
  if (!slot.occupied) {
    slot.occupied = true;
  } else {
    if (waiting.length >= PASSWORD_QUEUE_LIMIT) {
      throw new AppError({
        code: 'TOO_MANY_REQUESTS',
        reason: 'rate_limited',
        message: 'Too many attempts. Please wait a few minutes and try again.',
      });
    }
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        const index = waiting.indexOf(grant);
        if (index >= 0) waiting.splice(index, 1);
        try {
          checkRequestDeadline(signal);
        } catch (error) {
          reject(error);
        }
      };
      waiting.push(grant);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }
  try {
    checkRequestDeadline(signal);
    return await work();
  } finally {
    const next = waiting.shift();
    if (next === undefined) slot.occupied = false;
    else next();
  }
}

/**
 * argon2id with 19 MiB, 2 passes and 1 lane (OWASP's baseline). These are also
 * the library's defaults, which the seed uses, so every hash costs the same.
 */
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

let decoyHash: Promise<string> | undefined;

/** Invalid credentials always do password work, including malformed stored hashes. */
export async function verifyPassword(
  passwordHash: string | undefined,
  password: string,
  invalidHash?: () => void,
): Promise<boolean> {
  const fallback = await (decoyHash ??= hashPassword(randomUUID()));
  if (passwordHash?.startsWith('$argon2id$') === true) {
    try {
      return await verify(passwordHash, password);
    } catch {
      invalidHash?.();
    }
  }
  await verify(fallback, password);
  return false;
}
