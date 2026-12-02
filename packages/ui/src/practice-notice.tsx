import type { ReactNode } from 'react';
import { cn } from './cn.js';

export type PracticeNoticeProps = {
  /** The bold first sentence, such as "Practice provider: no real money moves." */
  lead: string;
  /** What is made up here, and what production does instead. */
  children?: ReactNode;
  className?: string;
};

/** Marks a screen where a stand-in provider acts, so nobody mistakes it for the real one. */
export function PracticeNotice({ lead, children, className }: PracticeNoticeProps) {
  return (
    <aside
      role="note"
      aria-label="Practice provider"
      className={cn(
        'rounded-md border border-line bg-info-tint p-3 text-sm text-info-ink',
        className,
      )}
    >
      <strong>{lead}</strong>
      {children !== undefined && <> {children}</>}
    </aside>
  );
}
