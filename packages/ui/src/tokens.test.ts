// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Reads the real stylesheet, so changing a colour there re-runs the contrast check on it.
const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const tokens = new Map(
  [...css.matchAll(/--color-([\w-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [m[1] ?? '', m[2] ?? '']),
);

function hex(token: string): string {
  const value = tokens.get(token);
  if (value === undefined) throw new Error(`styles.css has no hex colour token "${token}"`);
  return value;
}

/** Relative luminance as defined by WCAG 2.2. */
function luminance(colour: string): number {
  const channel = (start: number): number => {
    const c = Number.parseInt(colour.slice(start, start + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const surfaces = ['canvas', 'subtle', 'hover'];
const textPairs: [text: string, background: string][] = [
  ...['ink', 'ink-muted', 'accent', 'info', 'danger'].flatMap((text) =>
    surfaces.map((surface): [string, string] => [text, surface]),
  ),
  ['on-fill', 'ink'],
  ['on-fill', 'accent'],
  ['on-fill', 'accent-hover'],
  ['on-fill', 'danger'],
  ['on-fill', 'danger-hover'],
  ['neutral-ink', 'neutral-tint'],
  ['accent-ink', 'accent-tint'],
  ['info-ink', 'info-tint'],
  ['warning-ink', 'warning-tint'],
  ['danger-ink', 'danger-tint'],
];
const graphicPairs: [graphic: string, background: string][] = [
  ['control', 'canvas'],
  ['control', 'subtle'],
  ['focus', 'canvas'],
  ['focus', 'subtle'],
  ['focus', 'hover'],
  // A secondary button's outline while hovered, and the markers for the current page and tab
  ['control', 'hover'],
  ['accent', 'hover'],
  ['accent', 'canvas'],
  ['danger', 'canvas'],
];

describe('colour tokens', () => {
  it('checks the maths against known values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
  });

  it.each(textPairs)('%s text on %s is at least 4.5:1', (text, background) => {
    expect(contrast(hex(text), hex(background))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(graphicPairs)('%s outline on %s is at least 3:1', (graphic, background) => {
    expect(contrast(hex(graphic), hex(background))).toBeGreaterThanOrEqual(3);
  });

  it('keeps the brand colours exact, and confirms they are too light for text', () => {
    expect([hex('brand-grey'), hex('brand-emerald'), hex('brand-blue')]).toEqual([
      '#878787',
      '#10b981',
      '#3b82f6',
    ]);
    for (const brand of ['brand-grey', 'brand-emerald', 'brand-blue']) {
      expect(contrast(hex(brand), hex('canvas'))).toBeLessThan(4.5);
    }
  });
});
