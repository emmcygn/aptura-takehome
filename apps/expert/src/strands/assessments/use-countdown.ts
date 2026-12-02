import { useCallback, useEffect, useRef, useState } from 'react';
import { formatDuration } from './format';

/** The three fields of a server reply that say how long is left. */
export type DeadlineSample = {
  serverNow: string;
  dueAt: string | null;
  cutoffAt: string | null;
};

/**
 * Works out the time left from the server's clock and the browser's monotonic clock, never the
 * computer's own clock. Each reply says what time the server thought it was and when the attempt
 * is due. A reply from further back in time never shortens a later deadline.
 */
export class Deadline {
  /** The server's time minus the monotonic clock. A slow reply gives a smaller number. */
  private offset: number | null = null;
  private due: number | null = null;
  private cutoff: number | null = null;

  constructor(private readonly now: () => number) {}

  /** Returns how many milliseconds later the deadline moved, or 0. */
  observe(sample: DeadlineSample): number {
    const serverMs = Date.parse(sample.serverNow);
    if (Number.isNaN(serverMs)) return 0;
    // Only a reply that got here faster can move the clock on. A slow one never adds time.
    const offset = serverMs - this.now();
    if (this.offset === null || offset > this.offset) this.offset = offset;
    const before = this.due;
    this.due = later(this.due, sample.dueAt);
    this.cutoff = later(this.cutoff, sample.cutoffAt);
    return before !== null && this.due !== null && this.due > before ? this.due - before : 0;
  }

  get timed() {
    return this.due !== null;
  }

  /** What is known now, as a sample that is fresh as of this moment. Null when untimed. */
  sample(): DeadlineSample | null {
    if (this.offset === null || this.due === null) return null;
    return {
      serverNow: new Date(this.now() + this.offset).toISOString(),
      dueAt: new Date(this.due).toISOString(),
      cutoffAt: this.cutoff === null ? null : new Date(this.cutoff).toISOString(),
    };
  }

  private serverNow() {
    return this.offset === null ? 0 : this.now() + this.offset;
  }

  /** Null when there is no time limit. */
  remainingMs() {
    return this.due === null ? null : Math.max(0, this.due - this.serverNow());
  }

  cutoffRemainingMs() {
    return this.cutoff === null ? null : Math.max(0, this.cutoff - this.serverNow());
  }
}

function later(current: number | null, next: string | null) {
  if (next === null) return current;
  const parsed = Date.parse(next);
  if (Number.isNaN(parsed)) return current;
  return current === null || parsed > current ? parsed : current;
}

export type Countdown = {
  /** Whole seconds left, or null when there is no time limit. */
  remainingSeconds: number | null;
  /** The time limit is up: stop edits. */
  expired: boolean;
  /** The server's cutoff has passed: ask what counted. */
  pastCutoff: boolean;
  /** Text for a screen reader live region. Changes only at 5 minutes, 1 minute, the end and when the deadline moves. */
  announcement: string;
  /**
   * A reply said the attempt has ended for good. Time no longer matters to the person, so nothing
   * about it is shown or announced. `expired` and `pastCutoff` still follow the clock.
   */
  ended: boolean;
  /** Feed in every reply that carries the deadline, with its state when it has one. */
  observe: (sample: DeadlineSample & { state?: string }) => void;
};

/** `open` can still end, and `access_ended` can change back. */
const endsForGood = (state: string | undefined) =>
  state !== undefined && state !== 'open' && state !== 'access_ended';

type Flags = { five: boolean; one: boolean; end: boolean };

function flagsFor(seconds: number): Flags {
  return { five: seconds <= 300, one: seconds <= 60, end: seconds <= 0 };
}

export function useCountdown(
  initial: DeadlineSample,
  now: () => number = () => performance.now(),
): Countdown {
  const deadline = useRef<Deadline | null>(null);
  if (deadline.current === null) {
    deadline.current = new Deadline(now);
    deadline.current.observe(initial);
  }
  const read = useCallback(() => {
    const current = deadline.current;
    const ms = current?.remainingMs() ?? null;
    const cutoff = current?.cutoffRemainingMs() ?? null;
    return {
      seconds: ms === null ? null : Math.ceil(ms / 1000),
      pastCutoff: cutoff !== null && cutoff <= 0,
    };
  }, []);
  const [state, setState] = useState(read);
  const [announcement, setAnnouncement] = useState('');
  const [ended, setEnded] = useState(false);
  const endedRef = useRef(false);
  const flags = useRef<Flags | null>(null);
  if (flags.current === null) flags.current = flagsFor(state.seconds ?? Infinity);

  const refresh = useCallback(() => {
    const next = read();
    setState((previous) =>
      previous.seconds === next.seconds && previous.pastCutoff === next.pastCutoff
        ? previous
        : next,
    );
    const fired = flags.current;
    if (next.seconds === null || !fired || endedRef.current) return next;
    if (next.seconds <= 0 && !fired.end) {
      fired.end = fired.one = fired.five = true;
      setAnnouncement('Time is up.');
    } else if (next.seconds <= 60 && !fired.one) {
      fired.one = fired.five = true;
      setAnnouncement('1 minute left.');
    } else if (next.seconds <= 300 && !fired.five) {
      fired.five = true;
      setAnnouncement('5 minutes left.');
    }
    return next;
  }, [read]);

  useEffect(() => {
    const timer = setInterval(refresh, 250);
    return () => clearInterval(timer);
  }, [refresh]);

  const observe = useCallback(
    (sample: DeadlineSample & { state?: string }) => {
      const moved = deadline.current?.observe(sample) ?? 0;
      const next = read();
      // Once, and for good: a permanent ending never goes back.
      if (endsForGood(sample.state) && !endedRef.current) {
        endedRef.current = true;
        setEnded(true);
        setAnnouncement('');
      }
      if (moved > 1_000 && next.seconds !== null && !endedRef.current) {
        flags.current = flagsFor(next.seconds);
        setAnnouncement(
          `Your deadline changed. You now have ${formatDuration(next.seconds)} left.`,
        );
      }
      refresh();
    },
    [read, refresh],
  );

  return {
    remainingSeconds: state.seconds,
    expired: state.seconds === 0,
    pastCutoff: state.pastCutoff,
    announcement,
    ended,
    observe,
  };
}
