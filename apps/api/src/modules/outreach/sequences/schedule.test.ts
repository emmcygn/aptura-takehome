import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  dueAfter,
  isQuiet,
  nextSendableAt,
  oncePerDayAllows,
  stepAfter,
  stopReasonFor,
  timeZoneFor,
  type PersonState,
} from './schedule.js';

describe('scheduling', () => {
  it('puts the next step its delay in whole days after the last', () => {
    const at = new Date('2026-12-02T10:00:00Z');
    expect(dueAfter(at, 0)).toEqual(at);
    expect(dueAfter(at, 3)).toEqual(new Date('2026-12-05T10:00:00Z'));
  });

  it('walks the steps in order and stops at the maximum', () => {
    const steps = [{ position: 3 }, { position: 1 }, { position: 2 }];
    expect(stepAfter(steps, 0, 3)?.position).toBe(1);
    expect(stepAfter(steps, 1, 3)?.position).toBe(2);
    expect(stepAfter(steps, 2, 3)?.position).toBe(3);
    expect(stepAfter(steps, 3, 3)).toBeNull();
    expect(stepAfter(steps, 1, 1)).toBeNull(); // max steps 1: only the first goes out
  });

  it('allows one email per person per day', () => {
    const now = new Date('2026-12-02T12:00:00Z');
    expect(oncePerDayAllows(null, now)).toBeNull();
    expect(oncePerDayAllows(new Date(now.getTime() - DAY_MS), now)).toBeNull();
    expect(oncePerDayAllows(new Date('2026-12-02T09:00:00Z'), now)).toEqual(
      new Date('2026-12-03T09:00:00Z'),
    );
  });
});

describe('quiet hours', () => {
  const quiet = { startHour: 21, endHour: 8 };

  it('wraps midnight', () => {
    expect([20, 21, 23, 0, 7, 8].map((hour) => isQuiet(hour, quiet))).toEqual([
      false,
      true,
      true,
      true,
      true,
      false,
    ]);
    expect([8, 9, 17, 18].map((hour) => isQuiet(hour, { startHour: 9, endHour: 18 }))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it("waits until 08:00 in the person's own zone", () => {
    // 03:30 UTC is 22:30 the night before in New York: wait for 08:00 New York (13:00 UTC).
    const at = new Date('2026-12-02T03:30:00Z');
    expect(nextSendableAt(at, 'America/New_York', quiet)).toEqual(new Date('2026-12-02T13:00:00Z'));
    // The same moment is 12:30 in Tokyo: send now.
    expect(nextSendableAt(at, 'Asia/Tokyo', quiet)).toEqual(at);
  });

  it('ignores quiet hours when the zone is unknown or there are none', () => {
    const at = new Date('2026-12-02T03:30:00Z');
    expect(nextSendableAt(at, null, quiet)).toEqual(at);
    expect(nextSendableAt(at, 'America/New_York', null)).toEqual(at);
    expect(nextSendableAt(at, 'Not/AZone', quiet)).toEqual(at);
  });

  it('reads a zone from a location only when the country or state pins one down', () => {
    expect(timeZoneFor({ country: 'GB' })).toBe('Europe/London');
    expect(timeZoneFor({ country: 'US', region: 'ca' })).toBe('America/Los_Angeles');
    expect(timeZoneFor({ country: 'US' })).toBeNull();
    expect(timeZoneFor({ country: 'BR' })).toBeNull();
    expect(timeZoneFor(null)).toBeNull();
  });
});

describe('stop rules', () => {
  const person = (fields: Partial<PersonState> = {}): PersonState => ({
    erased: false,
    status: 'contacted',
    hasEmail: true,
    suppression: null,
    ...fields,
  });

  it('keeps going for a reachable person', () => {
    expect(stopReasonFor(person())).toBeNull();
    expect(stopReasonFor(person({ status: 'new' }))).toBeNull();
  });

  it('stops on reply, sign-up, unsubscribe, bounce and erasure', () => {
    expect(stopReasonFor(person({ status: 'replied' }))).toBe('replied');
    expect(stopReasonFor(person({ status: 'converted' }))).toBe('signed_up');
    expect(stopReasonFor(person({ suppression: 'unsubscribed' }))).toBe('unsubscribed');
    expect(stopReasonFor(person({ suppression: 'bounced' }))).toBe('bounced');
    expect(stopReasonFor(person({ suppression: 'complained' }))).toBe('bounced');
    expect(stopReasonFor(person({ suppression: 'manual' }))).toBe('suppressed');
    expect(stopReasonFor(person({ erased: true }))).toBe('erased');
    expect(stopReasonFor(person({ status: 'do_not_contact' }))).toBe('do_not_contact');
    expect(stopReasonFor(person({ hasEmail: false }))).toBe('no_email');
  });

  it('puts erasure and sign-up ahead of everything else', () => {
    expect(stopReasonFor(person({ erased: true, status: 'converted' }))).toBe('erased');
    expect(stopReasonFor(person({ status: 'converted', suppression: 'unsubscribed' }))).toBe(
      'signed_up',
    );
  });
});
