import { describe, expect, it } from 'vitest';
import { chaseCopy } from './chase.js';

describe('pipeline chase copy', () => {
  it.each([
    ['invited', 'invitation', '/projects'],
    ['test', 'test', '/assessments'],
    ['identity', 'identity', '/profile/id-check'],
    ['bank', 'bank', '/profile'],
    ['terms', 'terms', '/onboarding'],
  ] as const)('has a focused action for %s', (column, phrase, path) => {
    const copy = chaseCopy(column);
    expect(copy.message.toLowerCase()).toContain(phrase);
    expect(copy.path).toBe(path);
    expect(copy.actionLabel.length).toBeGreaterThan(4);
  });
});
