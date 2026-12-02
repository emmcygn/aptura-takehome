import { events, expertProfiles } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createTestApp } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { raceErasure } from '../../testing/lock-race.js';
import { saveDetails } from './details.js';

const database = useTestDatabase();

const input = {
  legalName: 'Ada Lovelace',
  phone: '+44 20 7946 0958',
  countryCode: 'GB',
  timezone: 'Europe/London',
  linkedinUrl: 'https://www.linkedin.com/in/ada',
  weeklyHoursAvailable: 12,
  hourlyRate: { minor: 9500, currency: 'GBP' },
};

describe('saving details against erasure', () => {
  it.each(['before', 'after'] as const)(
    'serializes erasure %s a details save on the expert row',
    async (when) => {
      const expert = await insertUser(database.db, 'expert');
      const { env } = createTestApp(database.db).deps;
      const { result } = await raceErasure(database, when, expert.id, (db) =>
        saveDetails({ db, env, deadline: undefined }, expert.id, input).then(
          (saved) => ({ saved }),
          (error: unknown) => ({ error }),
        ),
      );
      if (when === 'before') {
        expect(result).toMatchObject({ error: { name: 'ExpertErasedError' } });
      } else {
        expect(result).toEqual({ saved: { complete: true } });
      }

      const [profile] = await database.db
        .select()
        .from(expertProfiles)
        .where(eq(expertProfiles.userId, expert.id));
      // Nothing personal remains in either order.
      expect(profile).toMatchObject({
        legalName: null,
        phone: null,
        phoneNormalized: null,
        countryCode: null,
        timezone: null,
        linkedinUrl: null,
        weeklyHoursAvailable: null,
        hourlyRateMinor: null,
        rateCurrency: null,
      });
      const written = await database.db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.expertId, expert.id), eq(events.type, 'expert.details_updated')));
      expect(written.map(({ payload }) => payload)).toEqual(
        when === 'before' ? [] : [{ firstCompletion: true }],
      );
    },
  );
});
