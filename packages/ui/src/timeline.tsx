import type { ReactNode } from 'react';
import {
  formatDate,
  formatDateTime,
  formatRelativeTime,
  toInstant,
  type Instant,
} from './format.js';

export type TimelineEntry = {
  id: string;
  /** Who did it. Null means the system. */
  actor: string | null;
  /** What they did, worded to follow the name, such as "sent an offer". */
  action: ReactNode;
  at: Instant;
  details?: ReactNode;
};

export type TimelineProps = {
  /** What this is a history of. Read out by screen readers. */
  label: string;
  /** Shown in the order given. */
  entries: readonly TimelineEntry[];
  now: Instant;
  timeZone: string;
};

function timeText(at: Instant, now: Instant, timeZone: string): string {
  const relative = formatRelativeTime(at, { now, timeZone });
  const exact = formatDateTime(at, { timeZone });
  // For older entries the relative time is just the date, which `exact` already includes.
  return relative === formatDate(at, { timeZone }) ? exact : `${relative} · ${exact}`;
}

/** Who did what, and when. */
export function Timeline({ label, entries, now, timeZone }: TimelineProps) {
  return (
    // Safari ignores lists without bullets unless the role is written out.
    <ol role="list" aria-label={label} className="flex flex-col">
      {entries.map((entry) => (
        <li key={entry.id} className="group relative flex gap-3 pb-stack last:pb-0">
          <span
            aria-hidden="true"
            className="absolute top-4 bottom-0 left-1 w-px bg-line group-last:hidden"
          />
          <span
            aria-hidden="true"
            className="relative mt-2 size-2 shrink-0 rounded-full border border-control bg-canvas"
          />
          <div className="flex min-w-0 flex-col gap-0.5">
            <p>
              <span className="font-medium">{entry.actor ?? 'System'}</span> {entry.action}
            </p>
            <p className="text-[0.8125rem] text-ink-muted">
              <time dateTime={toInstant(entry.at).toISOString()}>
                {timeText(entry.at, now, timeZone)}
              </time>
            </p>
            {entry.details && (
              <div className="mt-1 rounded-lg border border-line bg-subtle px-3 py-2 wrap-anywhere">
                {entry.details}
              </div>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}
