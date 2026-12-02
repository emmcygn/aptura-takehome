import { describe, expect, it } from 'vitest';
import {
  abortedByLeaving,
  isLeavableRead,
  LEAVE_WINDOW_MS,
  type AbortedRequest,
} from './leaving.js';

const query: AbortedRequest = {
  method: 'GET',
  url: 'http://localhost:5174/api/trpc/jobs.opsList?batch=1&input=%7B%7D',
  error: 'net::ERR_ABORTED',
  startedAt: 2,
  failedAt: 10_000,
};
const leftAfterStart = [{ count: 3, at: 10_050 }];

describe('aborts caused by leaving a page', () => {
  it('excuses a tRPC query the page ended by navigating, reloading or closing', () => {
    expect(abortedByLeaving(query, leftAfterStart)).toBe(true);
    // The abort can be reported just before the navigation event.
    expect(abortedByLeaving(query, [{ count: 3, at: 10_000 - 100 }])).toBe(true);
    expect(
      abortedByLeaving({ ...query, url: 'http://localhost:5173/api/trpc/auth.me' }, leftAfterStart),
    ).toBe(true);
  });

  it('still fails an aborted mutation', () => {
    expect(abortedByLeaving({ ...query, method: 'POST' }, leftAfterStart)).toBe(false);
  });

  it('still fails any error other than an abort', () => {
    for (const error of [
      'net::ERR_FAILED',
      'net::ERR_CONNECTION_REFUSED',
      'net::ERR_INTERNET_DISCONNECTED',
    ]) {
      expect(abortedByLeaving({ ...query, error }, leftAfterStart)).toBe(false);
    }
  });

  it('excuses app code the page was still loading when it reloaded', () => {
    expect(
      abortedByLeaving(
        { ...query, url: 'http://localhost:5174/assets/page-Ct0Q.js' },
        leftAfterStart,
      ),
    ).toBe(true);
  });

  it('still fails an aborted GET that is not a tRPC query or app code', () => {
    expect(
      abortedByLeaving({ ...query, url: 'http://localhost:5174/api/upload' }, leftAfterStart),
    ).toBe(false);
  });

  it('still fails an abort while the page stays where it is', () => {
    expect(abortedByLeaving(query, [])).toBe(false);
    // Navigated before the query started: the query belonged to the new page.
    expect(abortedByLeaving(query, [{ count: 2, at: 10_000 }])).toBe(false);
    // Navigated long before or after the abort: unrelated.
    expect(abortedByLeaving(query, [{ count: 3, at: 10_000 - LEAVE_WINDOW_MS - 1 }])).toBe(false);
    expect(abortedByLeaving(query, [{ count: 3, at: 10_000 + LEAVE_WINDOW_MS + 1 }])).toBe(false);
  });

  it('treats only GETs to /api/trpc/ and /assets/ as leavable reads', () => {
    expect(isLeavableRead('GET', 'http://localhost:5174/assets/a.css')).toBe(true);
    expect(isLeavableRead('GET', 'http://localhost:5173/api/trpc/a.b,c.d?batch=1')).toBe(true);
    expect(isLeavableRead('POST', 'http://localhost:5173/api/trpc/auth.signIn')).toBe(false);
    expect(isLeavableRead('GET', 'http://localhost:5173/api/trpcx/a')).toBe(false);
    expect(isLeavableRead('GET', 'not a url')).toBe(false);
  });
});
