import type { Env } from '@aptura/config';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';
import type { SearchInput } from './query.js';

/*
 * A search cursor says which expert the search got to, so it's encrypted.
 * AES-256-GCM also refuses a changed cursor, or one for different filters or a
 * different ops user. It never grants access.
 */

type Secret = Pick<Env, 'SESSION_SECRET'>;

const CURSOR_MINUTES = 30;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const contents = z.strictObject({ after: z.uuid(), issuedAt: z.iso.datetime() });
export type SearchCursor = z.infer<typeof contents>;

/** A different use of the same secret can never read or make one of these. */
const keyFor = (env: Secret) =>
  createHmac('sha256', env.SESSION_SECRET).update('talent.search_cursor.v1').digest();

/** Everything that must be the same on the next page. It's checked, but not in the cursor. */
function boundTo(input: SearchInput, opsId: string): Buffer {
  const { skills, domains, score, projects, includeBlocked, limit } = input;
  const list = (values: readonly string[]) => values.map((value) => value.toLowerCase()).sort();
  return Buffer.from(
    JSON.stringify([
      opsId.toLowerCase(),
      [list(skills.terms), skills.match],
      [list(domains.terms), domains.match],
      score === null ? null : [score.assessmentId?.toLowerCase() ?? null, score.minimum],
      [list(projects.ids), projects.match],
      includeBlocked,
      limit,
    ]),
  );
}

export function encryptCursor(
  env: Secret,
  cursor: SearchCursor,
  input: SearchInput,
  opsId: string,
): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyFor(env), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(boundTo(input, opsId));
  const body = Buffer.concat([cipher.update(JSON.stringify(cursor), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

export function decryptCursor(
  env: Secret,
  value: string,
  input: SearchInput,
  opsId: string,
): SearchCursor {
  try {
    const bytes = Buffer.from(value, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', keyFor(env), bytes.subarray(0, IV_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(boundTo(input, opsId));
    decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const body = bytes.subarray(IV_BYTES + TAG_BYTES);
    const text = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    return contents.parse(JSON.parse(text));
  } catch {
    // Whatever is wrong with it, the answer is the same.
    throw new AppError({
      code: 'BAD_REQUEST',
      reason: 'invalid_input',
      message: 'Some of the values are not valid.',
    });
  }
}

/** Both times come from the database. One from the future, or over 30 minutes old, is refused. */
export function assertFresh({ issuedAt }: SearchCursor, now: string): void {
  const age = Date.parse(now) - Date.parse(issuedAt);
  if (!Number.isFinite(age) || age < 0 || age > CURSOR_MINUTES * 60_000) {
    throw new AppError({
      code: 'CONFLICT',
      reason: 'results_changed',
      message: 'This search is too old to continue. Start it again.',
    });
  }
}
