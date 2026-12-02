import { describe, expect, it } from 'vitest';
import { cn } from './cn.js';

describe('cn', () => {
  it('keeps our text size next to a text colour', () => {
    expect(cn('text-ui', 'text-ink')).toBe('text-ui text-ink');
  });

  it('keeps a button text colour next to the button and label sizes', () => {
    expect(cn('bg-ink text-on-fill', 'text-button')).toBe('bg-ink text-on-fill text-button');
    expect(cn('text-ink-muted', 'text-label')).toBe('text-ink-muted text-label');
  });

  it('lets a later class replace one of our sizes', () => {
    expect(cn('h-control px-control-x text-ui', 'h-8 px-2 text-sm')).toBe('h-8 px-2 text-sm');
  });
});
