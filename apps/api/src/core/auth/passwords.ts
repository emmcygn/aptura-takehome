import { randomUUID } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { checkRequestDeadline } from '../http/deadline.js';
import { AppError } from '../errors/app-error.js';

// Hold a slot for admission, lookup and Argon2. A burst can neither queue
// unlimited verification work nor allocate rate-limit rows from the overflow.
const PASSWORD_CONCURRENCY = 2;
const PASSWORD_QUEUE_LIMIT = 32;
const waiting: (() => void)[] = [];
let occupied = 0;

export async function withPasswordSlot<T>(
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  checkRequestDeadline(signal);
  if (occupied < PASSWORD_CONCURRENCY) {
    occupied++;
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
    if (next === undefined) occupied--;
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
