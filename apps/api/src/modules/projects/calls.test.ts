import { describe, expect, it } from 'vitest';
import { buildCallIcs, googleCalendarUrl } from './calls.js';

const call = {
  id: '00000000-0000-4000-8000-000000000001',
  title: 'DCF kickoff, group',
  startsAt: new Date('2026-12-08T10:00:00.000Z'),
  durationMinutes: 30,
  joinUrl: 'https://meet.example.test/dcf',
};

describe('project call calendar output', () => {
  it('builds a Google Calendar link with UTC start/end and the joining link', () => {
    const url = new URL(googleCalendarUrl(call));
    expect(url.hostname).toBe('calendar.google.com');
    expect(url.searchParams.get('dates')).toBe('20261208T100000Z/20261208T103000Z');
    expect(url.searchParams.get('location')).toBe(call.joinUrl);
  });

  it('builds a CRLF VCALENDAR with UTC times, UID, summary and URL', () => {
    const ics = buildCallIcs(call);
    expect(ics).toContain('BEGIN:VCALENDAR\r\n');
    expect(ics).toContain('BEGIN:VEVENT\r\n');
    expect(ics).toContain(`UID:${call.id}@aptura\r\n`);
    expect(ics).toContain('DTSTART:20261208T100000Z\r\n');
    expect(ics).toContain('DTEND:20261208T103000Z\r\n');
    expect(ics).toContain('SUMMARY:DCF kickoff\\, group\r\n');
    expect(ics).toContain(`URL:${call.joinUrl}\r\n`);
    expect(ics.endsWith('\r\n')).toBe(true);
    expect(ics.replaceAll('\r\n', '')).not.toContain('\n');
  });
});
