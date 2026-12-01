import { randomUUID } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';

/**
 * argon2id with 19 MiB, 2 passes and 1 lane (OWASP's baseline). These are also
 * the library's defaults, which the seed uses, so every hash costs the same.
 */
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

/** Made at start-up, so that the first sign-in with an unknown email is not slower. */
const decoyHash = hashPassword(randomUUID());

/**
 * Checks a password. When there is no usable hash (no such account, or an
 * erased one) it checks against a decoy and returns false, so that it takes
 * the same time and does not reveal which emails have accounts.
 */
export async function verifyPassword(
  passwordHash: string | undefined,
  password: string,
): Promise<boolean> {
  if (passwordHash === undefined || !passwordHash.startsWith('$argon2id$')) {
    await verify(await decoyHash, password);
    return false;
  }
  return verify(passwordHash, password);
}
