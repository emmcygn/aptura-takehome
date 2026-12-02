// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Deadline, useCountdown, type DeadlineSample } from './use-countdown';

let mono = 0;
const now = () => mono;
const advance = (ms: number) => {
  mono += ms;
};

const sample = (serverNow: string, dueAt: string | null, cutoffAt = dueAt): DeadlineSample => ({
  serverNow,
  dueAt,
  cutoffAt,
});
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, seconds)).toISOString();

beforeEach(() => {
  mono = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Deadline', () => {
  it('counts down on the monotonic clock, not the computer clock', () => {
    const deadline = new Deadline(now);
    deadline.observe(sample(at(0), at(600), at(605)));
    advance(100_000);
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    expect(deadline.remainingMs()).toBe(500_000);
    expect(deadline.cutoffRemainingMs()).toBe(505_000);
  });

  it('has no time limit when there is no deadline', () => {
    const deadline = new Deadline(now);
    deadline.observe(sample(at(0), null, null));
    expect(deadline.timed).toBe(false);
    expect(deadline.remainingMs()).toBeNull();
  });

  it('never lets an older reply shorten a newer deadline', () => {
    const deadline = new Deadline(now);
    deadline.observe(sample(at(0), at(600)));
    advance(10_000);
    // Extra time arrived: 5 more minutes.
    expect(deadline.observe(sample(at(10), at(900)))).toBe(300_000);
    // A slow reply from before the extension turns up late.
    deadline.observe(sample(at(5), at(600)));
    expect(deadline.remainingMs()).toBe(890_000);
  });

  it('does not add time when a slow reply arrives late', () => {
    const deadline = new Deadline(now);
    deadline.observe(sample(at(0), at(20), at(25)));
    advance(12_000);
    expect(deadline.remainingMs()).toBe(8_000);
    // Sent one second later by the server's clock, but it took 12 seconds to arrive.
    deadline.observe(sample(at(1), at(20), at(25)));
    expect(deadline.remainingMs()).toBe(8_000);
  });

  it('still takes a genuine extension from a slow reply', () => {
    const deadline = new Deadline(now);
    deadline.observe(sample(at(0), at(20), at(25)));
    advance(12_000);
    deadline.observe(sample(at(1), at(60), at(65)));
    expect(deadline.remainingMs()).toBe(48_000);
  });

  it('stops at zero', () => {
    const deadline = new Deadline(now);
    deadline.observe(sample(at(0), at(10), at(15)));
    advance(12_000);
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.cutoffRemainingMs()).toBe(3_000);
  });
});

describe('useCountdown', () => {
  it('says nothing for an untimed attempt', () => {
    const { result } = renderHook(() => useCountdown(sample(at(0), null, null), now));
    expect(result.current.remainingSeconds).toBeNull();
    expect(result.current.expired).toBe(false);
  });

  it('announces 5 minutes, 1 minute and the end, and nothing in between', () => {
    const { result } = renderHook(() => useCountdown(sample(at(0), at(400), at(405)), now));
    const heard: string[] = [];
    const tick = (seconds: number) => {
      for (let i = 0; i < seconds * 4; i += 1) {
        act(() => {
          advance(250);
          vi.advanceTimersByTime(250);
        });
        const text = result.current.announcement;
        if (text && heard.at(-1) !== text) heard.push(text);
      }
    };
    expect(result.current.remainingSeconds).toBe(400);
    tick(105);
    expect(heard).toEqual(['5 minutes left.']);
    tick(240);
    expect(heard).toEqual(['5 minutes left.', '1 minute left.']);
    tick(55);
    expect(heard.at(-1)).toBe('Time is up.');
    expect(heard).toHaveLength(3);
    expect(result.current.expired).toBe(true);
    expect(result.current.pastCutoff).toBe(false);
    tick(5);
    expect(result.current.pastCutoff).toBe(true);
  });

  it('announces a changed deadline', () => {
    const { result } = renderHook(() => useCountdown(sample(at(0), at(600), at(605)), now));
    act(() => {
      advance(30_000);
      result.current.observe(sample(at(30), at(900), at(905)));
    });
    expect(result.current.announcement).toBe(
      'Your deadline changed. You now have 14 minutes 30 seconds left.',
    );
    expect(result.current.remainingSeconds).toBe(870);
  });
});
