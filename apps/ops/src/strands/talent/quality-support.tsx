import { Badge, type BadgeTone } from '@aptura/ui';
import type { createApi } from '../../trpc';

type Api = ReturnType<typeof createApi>;
export type QualityRoster = Awaited<ReturnType<Api['quality']['roster']['query']>>;
export type QualityReview = Awaited<ReturnType<Api['quality']['review']['query']>>;
export type QualityRestaff = Awaited<ReturnType<Api['quality']['restaff']['query']>>;
export type QualityEval = Awaited<ReturnType<Api['quality']['evalSuite']['query']>>;
export type QualityExpert = Awaited<ReturnType<Api['quality']['expert']['query']>>;
export type Tier = QualityRoster['rows'][number]['tier']['tier'];

const TONES: Record<Tier, BadgeTone> = {
  restaff_priority: 'success',
  eligible: 'info',
  needs_review: 'warning',
  provisional: 'neutral',
  do_not_restaff: 'danger',
};

export function TierBadge({ tier }: { tier: { tier: Tier; label: string } }) {
  return <Badge tone={TONES[tier.tier]}>{tier.label}</Badge>;
}

/**
 * The composite with its 80% band as a whisker on a 0–100 track. The title
 * explains what the band means, so hovering it answers "why this tier".
 */
export function BandWhisker({
  composite,
  bandLow,
  bandHigh,
  explain,
}: {
  composite: number;
  bandLow: number;
  bandHigh: number;
  explain?: string;
}) {
  const title = `${composite.toFixed(1)} (80% band ${bandLow.toFixed(1)}–${bandHigh.toFixed(1)}). ${
    explain ?? 'Promotions use the low end; do not re-staff needs the high end under 55.'
  }`;
  return (
    <span className="inline-flex min-w-0 items-center gap-2" title={title}>
      <span className="font-medium tabular-nums">{composite.toFixed(1)}</span>
      <span
        aria-label={`Band ${bandLow.toFixed(0)} to ${bandHigh.toFixed(0)}`}
        role="img"
        className="relative inline-block h-2 w-24 rounded-full bg-line-soft"
      >
        <span
          className="absolute top-0 h-2 rounded-full bg-ink/30"
          style={{ left: `${bandLow}%`, width: `${Math.max(1, bandHigh - bandLow)}%` }}
        />
        <span className="absolute -top-0.5 h-3 w-0.5 bg-ink" style={{ left: `${composite}%` }} />
      </span>
    </span>
  );
}

export const qualityLinks = [
  { href: '/quality', label: 'Roster' },
  { href: '/quality/restaff', label: 'Re-staff' },
  { href: '/quality/eval', label: 'AI assessor eval' },
] as const;
