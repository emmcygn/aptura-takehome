import { v7 as uuidv7 } from 'uuid';
import { createHash } from 'node:crypto';

/**
 * New primary key. UUIDv7: the first 48 bits are a millisecond timestamp, so
 * ids sort by creation time and index inserts stay append-mostly.
 */
export function newId(): string {
  return uuidv7();
}

/** Deterministic UUID for idempotent, named seed fixtures. Never use for user-created rows. */
export function seedId(key: string): string {
  const hex = createHash('sha256').update(`aptura-seed:${key}`).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}
