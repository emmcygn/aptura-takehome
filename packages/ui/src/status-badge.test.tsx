import { APPLICATION_STATUSES } from '@aptura/db/enums';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BADGE_TONES, Badge } from './badge.js';
import { StatusBadge, applicationStatusMeta } from './status-badge.js';
import { expectAccessible } from './test/axe.js';

const audiences = ['expert', 'ops'] as const;
const cases = audiences.flatMap((audience) =>
  APPLICATION_STATUSES.map((status) => ({ audience, status })),
);

describe('StatusBadge', () => {
  it.each(cases)('shows a label and a tone for $status to $audience', ({ audience, status }) => {
    const meta = applicationStatusMeta(status, audience);
    expect(meta.label.trim()).not.toBe('');
    expect(BADGE_TONES).toContain(meta.tone);

    const { container } = render(<StatusBadge status={status} audience={audience} />);
    expect(screen.getByText(meta.label)).toBeVisible();
    expect(container.querySelector(`[data-tone="${meta.tone}"]`)).not.toBeNull();
  });

  it.each(audiences)('gives every status its own label for %s', (audience) => {
    const labels = APPLICATION_STATUSES.map((s) => applicationStatusMeta(s, audience).label);
    expect(new Set(labels).size).toBe(APPLICATION_STATUSES.length);
  });

  it('never shows a raw database value', () => {
    for (const { status, audience } of cases) {
      expect(applicationStatusMeta(status, audience).label).not.toContain('_');
    }
  });

  it('words "declined" kindly for experts, without claiming who decided', () => {
    // An expert turning down an offer also ends in `declined`, so "Not selected" could be false.
    const meta = applicationStatusMeta('declined', 'expert');
    expect(meta).toEqual({ label: 'Not going ahead', tone: 'neutral' });
    expect(applicationStatusMeta('declined', 'ops').label).toBe('Declined');
  });

  it('is accessible', async () => {
    render(
      <>
        {cases.map(({ status, audience }) => (
          <StatusBadge key={status + audience} status={status} audience={audience} />
        ))}
      </>,
    );
    await expectAccessible();
  });
});

describe('Badge', () => {
  it.each(BADGE_TONES)('pairs the %s tone with an icon hidden from screen readers', (tone) => {
    const { container } = render(<Badge tone={tone}>Under review</Badge>);
    expect(screen.getByText('Under review')).toBeVisible();
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('uses a different icon shape for each tone, so colour is never the only cue', () => {
    const shapes = BADGE_TONES.map((tone) => {
      const { container } = render(<Badge tone={tone}>x</Badge>);
      return container.querySelector('svg')?.innerHTML;
    });
    expect(new Set(shapes).size).toBe(BADGE_TONES.length);
  });
});
