const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** `15 minutes`, `1 hour 30 minutes`, `45 seconds`. */
export function formatDuration(totalSeconds: number) {
  const seconds = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(plural(hours, 'hour'));
  if (minutes > 0) parts.push(plural(minutes, 'minute'));
  if (rest > 0 && hours === 0) parts.push(plural(rest, 'second'));
  return parts.length > 0 ? parts.join(' ') : plural(0, 'second');
}

/** `8:14`, or `1:02:03` with hours. */
export function formatClock(totalSeconds: number) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(seconds % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

export function formatHours(hours: number) {
  if (hours % 24 === 0 && hours > 0) return plural(hours / 24, 'day');
  return plural(hours, 'hour');
}

/** `10:42` in the expert's own time zone. */
export function formatTime(iso: string) {
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(
    new Date(iso),
  );
}

/** `1 Dec 2026`. */
export function formatDay(iso: string) {
  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(iso));
}

/** `1 Dec 2026, 10:42 GMT`. */
export function formatWhen(iso: string) {
  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(iso));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value: string | undefined): value is string =>
  value !== undefined && UUID.test(value);

// Only the IDs may use capitals. The route and query words are exact.
const ID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const START_PATHS = [
  new RegExp(`^/assessments/start/step/${ID}$`),
  new RegExp(
    `^/assessments/start/project/${ID}/${ID}(\\?consentKind=(offer|invitation)&consentId=${ID})?$`,
  ),
];

/** A Start page path from the server, if it is exactly one of ours. Anything else is ignored. */
export function safePath(path: string | null | undefined) {
  return typeof path === 'string' && START_PATHS.some((pattern) => pattern.test(path))
    ? path
    : null;
}
