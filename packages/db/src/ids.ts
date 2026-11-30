import { v7 as uuidv7 } from 'uuid';

/**
 * New primary key. UUIDv7: the first 48 bits are a millisecond timestamp, so
 * ids sort by creation time and index inserts stay append-mostly.
 */
export function newId(): string {
  return uuidv7();
}
