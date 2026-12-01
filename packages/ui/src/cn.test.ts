import { describe, expect, it } from 'vitest';
import { cn } from './cn.js';

describe('cn', () => {
  it('keeps our text size next to a text colour', () => {
    expect(cn('text-ui', 'text-ink')).toBe('text-ui text-ink');
  });

  it('lets a later class replace one of our sizes', () => {
    expect(cn('h-control px-control-x text-ui', 'h-8 px-2 text-sm')).toBe('h-8 px-2 text-sm');
  });
});
