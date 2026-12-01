import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Info,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from './cn.js';

export const BADGE_TONES = ['neutral', 'info', 'success', 'warning', 'danger'] as const;
export type BadgeTone = (typeof BADGE_TONES)[number];

// Each tone has its own icon shape as well as a colour, so colour is never the only cue.
const TONES: Record<BadgeTone, { className: string; icon: LucideIcon }> = {
  neutral: { className: 'bg-neutral-tint text-neutral-ink', icon: CircleDashed },
  info: { className: 'bg-info-tint text-info-ink', icon: Info },
  success: { className: 'bg-accent-tint text-accent-ink', icon: CircleCheck },
  warning: { className: 'bg-warning-tint text-warning-ink', icon: CircleAlert },
  danger: { className: 'bg-danger-tint text-danger-ink', icon: CircleX },
};

export type BadgeProps = {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
};

/** A short status label. For application statuses, use `StatusBadge`. */
export function Badge({ tone = 'neutral', children, className }: BadgeProps) {
  const { className: toneClass, icon: Icon } = TONES[tone];
  return (
    <span
      data-tone={tone}
      className={cn(
        'inline-flex w-fit items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap',
        toneClass,
        className,
      )}
    >
      <Icon aria-hidden="true" className="size-3 shrink-0" />
      {children}
    </span>
  );
}
