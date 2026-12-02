import type { ReactNode } from 'react';
import { cn } from './cn.js';

/** Where a provider stands: a built-in stand-in, the real provider's sandbox, or live. */
export type ProviderMode = 'practice' | 'test' | 'live';

export type PracticeNoticeProps = {
  /** The bold first sentence, such as "Practice provider: no real money moves." */
  lead: string;
  /** What is made up here, and what production does instead. */
  children?: ReactNode;
  className?: string;
  /**
   * The provider's mode from `system.providerModes`. The notice shows for `practice` and
   * `test` and disappears for `live`. While the mode is loading (undefined) it shows, so a
   * stand-in is never mistaken for the real thing.
   */
  mode?: ProviderMode | undefined;
};

/** Marks a screen where a stand-in provider acts, so nobody mistakes it for the real one. */
export function PracticeNotice({ lead, children, className, mode }: PracticeNoticeProps) {
  if (mode === 'live') return null;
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
