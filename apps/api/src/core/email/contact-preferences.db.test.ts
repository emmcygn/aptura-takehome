import { expertAvailability, expertContactPreferences, type Db } from '@aptura/db';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { retryableTransaction } from '../transaction.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import {
  availabilityStatus,
  confirmAvailability,
  isUnavailableSql,
  readAvailability,
  saveAvailability,
} from '../expert-availability.js';
import { saveContactPreferences, readContactPreferences } from './contact-preferences.js';
import { sendTemplatedEmail } from './send-templated-email.js';
import { SAMPLE_VARS } from './templates/samples.js';

const database = useTestDatabase();

function send(db: Db, userId: string, template: 'expert.nudge' | 'expert.welcome', key: string) {
  return retryableTransaction(db, (tx) =>
    sendTemplatedEmail(tx, {
      to: { userId },
      template,
      vars: SAMPLE_VARS[template],
      dedupeKey: key,
    }),
  );
}

const open = {
  weeklyHours: 10,
  timezone: 'Europe/London',
  availableFrom: null,
  availableUntil: null,
  unavailable: false,
  returnsOn: null,
};

describe('expert availability', () => {
  it('defaults to available but stale, and saving resets the check-in clock', async () => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    const before = await readAvailability(db, expert.id);
    expect(before).toMatchObject({
      unavailable: false,
      confirmedAt: null,
      stale: true,
      status: 'available',
    });

    const saved = await saveAvailability(db, expert.id, {
      ...open,
      unavailable: true,
      returnsOn: '2099-01-01',
    });
    expect(saved).toMatchObject({
      weeklyHours: 10,
      timezone: 'Europe/London',
      unavailable: true,
      returnsOn: '2099-01-01',
      stale: false,
      status: 'unavailable',
    });

    await db
      .update(expertAvailability)
      .set({ confirmedAt: sql`now() - interval '31 days'` })
      .where(eq(expertAvailability.expertId, expert.id));
    expect((await readAvailability(db, expert.id)).stale).toBe(true);
    expect((await confirmAvailability(db, expert.id)).stale).toBe(false);
  });

  it('the database refuses a return date without "not available", and an inverted window', async () => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    await expect(
      db
        .insert(expertAvailability)
        .values({ expertId: expert.id, unavailable: false, returnsOn: '2099-01-01' }),
    ).rejects.toThrow();
    await expect(
      db
        .insert(expertAvailability)
        .values({ expertId: expert.id, availableFrom: '2030-02-01', availableUntil: '2030-01-01' }),
    ).rejects.toThrow();
  });

  it('isUnavailableSql matches only experts who are away and not back yet', async () => {
    const { db } = database;
    const away = await insertUser(db, 'expert');
    const back = await insertUser(db, 'expert');
    await saveAvailability(db, away.id, { ...open, unavailable: true, returnsOn: null });
    await saveAvailability(db, back.id, { ...open, unavailable: true, returnsOn: '2000-01-01' });
    const rows = await db
      .select({ id: expertAvailability.expertId })
      .from(expertAvailability)
      .where(isUnavailableSql(expertAvailability.expertId));
    expect(rows.map(({ id }) => id).filter((id) => id === away.id || id === back.id)).toEqual([
      away.id,
    ]);
    expect(
      availabilityStatus({
        unavailable: true,
        returnsOn: '2000-01-01',
        availableFrom: null,
        availableUntil: null,
      }),
    ).toBe('available');
    expect(
      availabilityStatus({
        unavailable: false,
        returnsOn: null,
        availableFrom: '2999-01-01',
        availableUntil: null,
      }),
    ).toBe('outside_window');
  });
});

describe('contact preferences and the shared send check', () => {
  it('stores choices; the database refuses unknown channels and topics', async () => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    expect(await readContactPreferences(db, expert.id)).toEqual({
      channels: ['email'],
      frequency: 'any',
      topics: ['new_projects', 'bring_back', 'reminders'],
    });
    await saveContactPreferences(db, expert.id, {
      channels: ['email'],
      frequency: 'weekly_digest',
      topics: ['bring_back'],
    });
    expect(await readContactPreferences(db, expert.id)).toMatchObject({
      frequency: 'weekly_digest',
      topics: ['bring_back'],
    });
    await expect(
      db
        .update(expertContactPreferences)
        .set({ topics: ['spam'] })
        .where(eq(expertContactPreferences.expertId, expert.id)),
    ).rejects.toThrow();
  });

  it('blocks a reminder when the topic is off, but never a transactional email', async () => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    await saveContactPreferences(db, expert.id, {
      channels: ['email'],
      frequency: 'any',
      topics: ['new_projects'],
    });
    expect(await send(db, expert.id, 'expert.nudge', `nudge:${expert.id}`)).toEqual({
      queued: false,
      blockedBy: 'topic_off',
    });
    expect((await send(db, expert.id, 'expert.welcome', `welcome:${expert.id}`)).queued).toBe(true);
  });

  it('blocks every optional email when email is not a chosen channel', async () => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    await saveContactPreferences(db, expert.id, {
      channels: [],
      frequency: 'any',
      topics: ['reminders'],
    });
    expect(await send(db, expert.id, 'expert.nudge', `nudge:${expert.id}`)).toEqual({
      queued: false,
      blockedBy: 'channel_off',
    });
  });

  it('weekly digest lets one optional email through per 7 days', async () => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    await saveContactPreferences(db, expert.id, {
      channels: ['email'],
      frequency: 'weekly_digest',
      topics: ['reminders'],
    });
    expect((await send(db, expert.id, 'expert.nudge', `nudge:1:${expert.id}`)).queued).toBe(true);
    expect(await send(db, expert.id, 'expert.nudge', `nudge:2:${expert.id}`)).toEqual({
      queued: false,
      blockedBy: 'weekly_digest',
    });
  });

  it('sends with default preferences', async () => {
    const { db } = database;
    const expert = await insertUser(db, 'expert');
    expect((await send(db, expert.id, 'expert.nudge', `nudge:${expert.id}`)).queued).toBe(true);
  });
});
