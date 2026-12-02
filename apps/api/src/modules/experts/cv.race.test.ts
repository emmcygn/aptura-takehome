import {
  events,
  expertCvAttachments,
  expertProfiles,
  files,
  newId,
  outboxMessages,
  type Db,
} from '@aptura/db';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { lockRace, userForUpdate } from '../../testing/lock-race.js';
import { cvContracts } from './cv-service.js';

/*
 * Attach against erasure, in both orders, is already proved by
 * `serializes erasure %s attachment` in `core/files/cv.test.ts`.
 */

const database = useTestDatabase();

async function fixture() {
  const expert = await insertUser(database.db, 'expert');
  const file = async () => {
    const id = newId();
    await database.db.insert(files).values({
      id,
      ownerUserId: expert.id,
      kind: 'cv',
      storageKey: `test/${id}`,
      contentType: 'text/plain',
      sizeBytes: 8,
      uploadedAt: new Date(),
      checkedAt: new Date(),
    });
    return id;
  };
  const attach = (fileId: string, db: Db = database.db) =>
    cvContracts.attachCv(db, { expertId: expert.id, fileId });
  // The first request holds the expert row; the second waits for that same lock.
  const race = (first: string, second: string) =>
    lockRace(database, {
      first: (db) => attach(first, db),
      second: (db) => attach(second, db),
      userId: expert.id,
      pauseAfter: userForUpdate,
      waitsOn: userForUpdate,
    });
  const state = async () => {
    const [profile] = await database.db
      .select({ cvFileId: expertProfiles.cvFileId })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expert.id));
    const ledger = await database.db
      .select({ fileId: expertCvAttachments.fileId })
      .from(expertCvAttachments)
      .where(eq(expertCvAttachments.expertId, expert.id));
    const attached = await database.db
      .select({ fileId: sql<string>`${events.payload}->>'fileId'` })
      .from(events)
      .where(and(eq(events.expertId, expert.id), eq(events.type, 'expert.cv_attached')));
    const parses = await database.db
      .select({ fileId: sql<string>`${outboxMessages.payload}->>'fileId'` })
      .from(outboxMessages)
      .where(
        sql`${outboxMessages.jobName} = 'profile.parse' AND ${outboxMessages.payload}->>'expertId' = ${expert.id}`,
      );
    return { current: profile?.cvFileId, ledger, attached, parses };
  };
  return { file, race, state, attach };
}

describe('CV attachment races', () => {
  it.each(['A then B', 'B then A'] as const)(
    'two different first attachments, %s: the one that commits last is current',
    async (order) => {
      const { file, race, state, attach } = await fixture();
      const [a, b] = [await file(), await file()];
      const [first, second] = order === 'A then B' ? [a, b] : [b, a];
      const [one, two] = await race(first, second);
      expect([one.status, two.status]).toEqual(['attached', 'attached']);

      const saved = await state();
      expect(saved.current).toBe(second);
      expect(saved.ledger.map(({ fileId }) => fileId).sort()).toEqual([a, b].sort());
      expect(saved.attached.map(({ fileId }) => fileId).sort()).toEqual([a, b].sort());
      expect(saved.parses.map(({ fileId }) => fileId).sort()).toEqual([a, b].sort());
      // Going back to the earlier file is refused, and nothing changes.
      expect(await attach(first)).toEqual({ status: 'refused', reason: 'cv_older_file' });
      expect(await state()).toEqual(saved);
    },
  );

  it('two retries of one attachment save one event and one intake job', async () => {
    const { file, race, state } = await fixture();
    const a = await file();
    const [one, two] = await race(a, a);
    expect([one.status, two.status]).toEqual(['attached', 'already_attached']);
    const saved = await state();
    expect(saved.current).toBe(a);
    expect(saved.ledger).toEqual([{ fileId: a }]);
    expect(saved.attached).toEqual([{ fileId: a }]);
    expect(saved.parses).toEqual([{ fileId: a }]);
  });
});
