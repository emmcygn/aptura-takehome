import type { Env } from '@aptura/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';

type Secret = Pick<Env, 'SESSION_SECRET'>;

export const CURSOR_MINUTES = 30;

const cursorSchema = z.strictObject({
  projectId: z.uuid(),
  group: z.enum(['ranked', 'needs_checking', 'excluded']),
  includePipeline: z.boolean(),
  limit: z.int().min(1).max(50),
  offset: z.int().min(1).max(10_000_000),
  /** When page 1 was read: exact database time, as text. */
  asOf: z.iso.datetime({ precision: 6 }),
  /** Covers everything used or shown for everyone considered, and the rules. */
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
export type MatchCursor = z.infer<typeof cursorSchema>;

/** A different use of the same secret can never produce a valid cursor. */
function sign(env: Secret, body: string): Buffer {
  return createHmac('sha256', env.SESSION_SECRET).update(`talent.match_cursor.v1:${body}`).digest();
}

export function encodeCursor(env: Secret, cursor: MatchCursor): string {
  const body = Buffer.from(JSON.stringify(cursor)).toString('base64url');
  return `${body}.${sign(env, body).toString('base64url')}`;
}

export function resultsChanged(): AppError {
  return new AppError({
    code: 'CONFLICT',
    reason: 'results_changed',
    message: 'These results have changed. Refresh to see the latest.',
  });
}

function invalidCursor(): AppError {
  return new AppError({
    code: 'BAD_REQUEST',
    reason: 'invalid_input',
    message: 'Some of the values are not valid.',
  });
}

/** Checks the signature, the shape and that it continues this exact list. It grants no access. */
export function decodeCursor(
  env: Secret,
  value: string,
  scope: Pick<MatchCursor, 'projectId' | 'group' | 'includePipeline' | 'limit'>,
): MatchCursor {
  const [body, signature, ...rest] = value.split('.');
  if (body === undefined || signature === undefined || rest.length > 0) throw invalidCursor();
  const expected = sign(env, body);
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw invalidCursor();
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  const parsed = cursorSchema.safeParse(json);
  if (!parsed.success) throw invalidCursor();
  const cursor = parsed.data;
  if (
    cursor.projectId !== scope.projectId ||
    cursor.group !== scope.group ||
    cursor.includePipeline !== scope.includePipeline ||
    cursor.limit !== scope.limit
  ) {
    throw invalidCursor();
  }
  return cursor;
}

/** Both times come from the database. A cursor from the future, or over 30 minutes old, is stale. */
export function assertFresh(cursor: Pick<MatchCursor, 'asOf'>, now: string): void {
  const age = Date.parse(now) - Date.parse(cursor.asOf);
  if (!Number.isFinite(age) || age < 0 || age > CURSOR_MINUTES * 60_000) throw resultsChanged();
}
