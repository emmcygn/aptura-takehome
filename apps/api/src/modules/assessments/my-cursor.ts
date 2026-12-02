import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Env } from '@aptura/config';
import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';

const position = z.strictObject({
  steps: z.uuid().nullable(),
  attempts: z
    .strictObject({
      // The exact database time, so rows with the same millisecond keep their order.
      startedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
      id: z.uuid(),
    })
    .nullable(),
});
/** The last row shown in each list. Null means that list has ended. */
export type Position = z.infer<typeof position>;

type CursorEnv = Pick<Env, 'SESSION_SECRET'>;

/** Signed for one expert, so a cursor that was changed or belongs to someone else is refused. */
function sign(env: CursorEnv, expertId: string, body: string): Buffer {
  return createHmac('sha256', env.SESSION_SECRET)
    .update(JSON.stringify(['assessments.mine', expertId, body]))
    .digest();
}

export function writeCursor(env: CursorEnv, expertId: string, value: Position): string {
  const body = Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${body}.${sign(env, expertId, body).toString('base64url')}`;
}

export function readCursor(env: CursorEnv, expertId: string, cursor: string): Position {
  const [body = '', signature = '', ...extra] = cursor.split('.');
  const given = Buffer.from(signature, 'base64url');
  const expected = sign(env, expertId, body);
  if (
    extra.length === 0 &&
    given.length === expected.length &&
    timingSafeEqual(given, expected) &&
    given.toString('base64url') === signature
  ) {
    const parsed = position.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString()));
    if (parsed.success) return parsed.data;
  }
  throw new AppError({
    code: 'BAD_REQUEST',
    reason: 'invalid_cursor',
    message: 'This page of the list is no longer valid. Reload the list.',
  });
}
