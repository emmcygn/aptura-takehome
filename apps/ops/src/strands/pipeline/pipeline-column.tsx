import { Button } from '@aptura/ui';
import type { ReactNode } from 'react';

export function PipelineColumn({
  title,
  count,
  onChaseAll,
  scrollable = false,
  children,
}: {
  title: string;
  count: number;
  onChaseAll?: () => void;
  scrollable?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={`${title}, ${count}`}
      className="flex w-[10.5rem] shrink-0 flex-col gap-2 rounded-xl border border-line bg-subtle/50 p-2 min-[1280px]:min-w-0 min-[1280px]:flex-1 min-[1280px]:basis-0"
    >
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-1">
        <h2 className="font-heading text-base">
          {title} <span className="text-ink-muted">{count}</span>
        </h2>
        {onChaseAll !== undefined && count > 0 && (
          <Button className="px-2 text-xs" onClick={onChaseAll}>
            Chase all ({count})
          </Button>
        )}
      </div>
      <div
        className={`flex flex-col gap-2 ${scrollable ? 'max-h-[52rem] overflow-y-auto pr-1' : ''}`}
      >
        {children}
      </div>
    </section>
  );
}
