import type { ReactNode } from 'react';
import { cn } from './cn.js';

export const BADGE_TONES = ['neutral', 'info', 'success', 'warning', 'danger'] as const;
export type BadgeTone = (typeof BADGE_TONES)[number];

// The words carry the meaning, and each tone also has its own small marker shape, so colour is never
// the only cue. Small marks rather than an icon set, as on aptura.ai.
const MARKERS: Record<BadgeTone, ReactNode> = {
  neutral: <circle cx="4" cy="4" r="2.75" fill="none" stroke="currentColor" strokeWidth="1.5" />,
  info: <circle cx="4" cy="4" r="3" fill="currentColor" />,
  success: (
    <path d="M1.25 4.25 3.25 6.25 6.75 1.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
  ),
  warning: <path d="M4 0.5 7.5 4 4 7.5 0.5 4Z" fill="currentColor" />,
  danger: <rect x="0.5" y="3" width="7" height="2" fill="currentColor" />,
};

const TONES: Record<BadgeTone, string> = {
  neutral: 'bg-neutral-tint text-neutral-ink',
  info: 'bg-info-tint text-info-ink',
  success: 'bg-accent-tint text-accent-ink',
  warning: 'bg-warning-tint text-warning-ink',
  danger: 'bg-danger-tint text-danger-ink',
};

export type BadgeProps = {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
};

/** A short status label. For application statuses, use `StatusBadge`. */
export function Badge({ tone = 'neutral', children, className }: BadgeProps) {
  return (
    <span
      data-tone={tone}
      className={cn(
        'inline-flex w-fit items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs leading-4 font-medium whitespace-nowrap',
        TONES[tone],
        className,
      )}
    >
      <svg aria-hidden="true" viewBox="0 0 8 8" className="size-2 shrink-0">
        {MARKERS[tone]}
      </svg>
      {children}
    </span>
  );
}
