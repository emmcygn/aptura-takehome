/*
 * The sequence rules as pure functions: when a step is due, quiet hours in the
 * person's time zone, the once-a-day limit and why an enrollment stops. The
 * database code in `engine.ts` calls these, and the unit tests cover them.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;
/** At most one outreach email per person in any 24 hours, across every sequence and first touch. */
export const ONE_PER_DAY_MS = DAY_MS;
/** The project-outreach rule: one sequence per person per project in this window. */
export const PROJECT_OUTREACH_WINDOW_DAYS = 7;

export const STOP_REASONS = [
  'replied',
  'signed_up',
  'unsubscribed',
  'bounced',
  'suppressed',
  'do_not_contact',
  'erased',
  'no_email',
  'send_failed',
  'unknown_outcome',
  'stopped_by_ops',
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

export function dueAfter(from: Date, delayDays: number): Date {
  return new Date(from.getTime() + delayDays * DAY_MS);
}

export type QuietHours = { startHour: number; endHour: number };

/** The hour (0–23) at `at` in an IANA time zone, or null for an unknown zone. */
export function hourIn(at: Date, timeZone: string): number | null {
  try {
    const hour = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(at);
    return Number(hour);
  } catch {
    return null;
  }
}

/** Quiet hours may wrap midnight: 21 to 8 means 21:00–07:59. */
export function isQuiet(hour: number, quiet: QuietHours): boolean {
  return quiet.startHour < quiet.endHour
    ? hour >= quiet.startHour && hour < quiet.endHour
    : hour >= quiet.startHour || hour < quiet.endHour;
}

/**
 * The earliest time at or after `at` outside quiet hours in the person's zone.
 * Without a known zone, or without quiet hours, it is `at`: the rule only applies
 * when we know where the person is.
 */
export function nextSendableAt(at: Date, timeZone: string | null, quiet: QuietHours | null): Date {
  if (timeZone === null || quiet === null) return at;
  const hour = hourIn(at, timeZone);
  if (hour === null || !isQuiet(hour, quiet)) return at;
  const topOfHour = new Date(Math.floor(at.getTime() / 3_600_000) * 3_600_000);
  for (let step = 1; step <= 25; step += 1) {
    const candidate = new Date(topOfHour.getTime() + step * 3_600_000);
    const candidateHour = hourIn(candidate, timeZone);
    if (candidateHour !== null && !isQuiet(candidateHour, quiet)) return candidate;
  }
  return at;
}

/** When the once-a-day rule next allows an email, given the last one; null means now. */
export function oncePerDayAllows(lastSentAt: Date | null, now: Date): Date | null {
  if (lastSentAt === null) return null;
  const next = new Date(lastSentAt.getTime() + ONE_PER_DAY_MS);
  return next > now ? next : null;
}

export type PersonState = {
  /** The person no longer resolves, or their data is erased. */
  erased: boolean;
  status: 'new' | 'contacted' | 'replied' | 'converted' | 'do_not_contact';
  hasEmail: boolean;
  /** The reason on the strongest matching suppression row, if any. */
  suppression: 'unsubscribed' | 'bounced' | 'complained' | 'manual' | 'erased' | null;
  /** The person is an expert whose contact preferences refuse new-project email. */
  preferenceBlocked?: boolean;
};

/** Why an enrollment must stop now, or null to keep going. Checked before every step. */
export function stopReasonFor(person: PersonState): StopReason | null {
  if (person.erased) return 'erased';
  if (person.status === 'converted') return 'signed_up';
  switch (person.suppression) {
    case 'unsubscribed':
      return 'unsubscribed';
    case 'bounced':
    case 'complained':
      return 'bounced';
    case 'erased':
      return 'erased';
    case 'manual':
      return 'suppressed';
    case null:
      break;
  }
  // After unsubscribe, so an unsubscribe is always the reason shown.
  if (person.preferenceBlocked === true) return 'suppressed';
  if (person.status === 'do_not_contact') return 'do_not_contact';
  if (person.status === 'replied') return 'replied';
  if (!person.hasEmail) return 'no_email';
  return null;
}

/** The step to send after `position`, or null when the sequence is done for this person. */
export function stepAfter<Step extends { position: number }>(
  steps: readonly Step[],
  position: number,
  maxSteps: number,
): Step | null {
  const next = steps
    .filter((step) => step.position > position)
    .sort((a, b) => a.position - b.position)[0];
  if (next === undefined || next.position > maxSteps) return null;
  return next;
}

/*
 * Time zones we can tell from a country alone. Countries that span several zones
 * (US, CA, AU, BR, RU, MX...) are left unknown unless a region narrows them.
 */
const COUNTRY_ZONES: Record<string, string> = {
  GB: 'Europe/London',
  IE: 'Europe/Dublin',
  FR: 'Europe/Paris',
  DE: 'Europe/Berlin',
  ES: 'Europe/Madrid',
  IT: 'Europe/Rome',
  NL: 'Europe/Amsterdam',
  BE: 'Europe/Brussels',
  CH: 'Europe/Zurich',
  AT: 'Europe/Vienna',
  SE: 'Europe/Stockholm',
  NO: 'Europe/Oslo',
  DK: 'Europe/Copenhagen',
  FI: 'Europe/Helsinki',
  PL: 'Europe/Warsaw',
  PT: 'Europe/Lisbon',
  IN: 'Asia/Kolkata',
  JP: 'Asia/Tokyo',
  SG: 'Asia/Singapore',
  IL: 'Asia/Jerusalem',
  NZ: 'Pacific/Auckland',
  ZA: 'Africa/Johannesburg',
};
const US_STATE_ZONES: Record<string, string> = {
  NY: 'America/New_York',
  MA: 'America/New_York',
  PA: 'America/New_York',
  FL: 'America/New_York',
  GA: 'America/New_York',
  NC: 'America/New_York',
  OH: 'America/New_York',
  IL: 'America/Chicago',
  TX: 'America/Chicago',
  MN: 'America/Chicago',
  CO: 'America/Denver',
  AZ: 'America/Phoenix',
  CA: 'America/Los_Angeles',
  WA: 'America/Los_Angeles',
  OR: 'America/Los_Angeles',
};

export function timeZoneFor(location: { country?: string | null; region?: string | null } | null) {
  const country = location?.country?.toUpperCase();
  if (country === undefined) return null;
  if (country === 'US') {
    const region = location?.region?.trim().toUpperCase();
    return region === undefined ? null : (US_STATE_ZONES[region] ?? null);
  }
  return COUNTRY_ZONES[country] ?? null;
}
