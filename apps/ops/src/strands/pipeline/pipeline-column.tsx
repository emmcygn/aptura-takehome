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
      className="flex w-[15rem] shrink-0 flex-col gap-3 rounded-xl border border-line bg-subtle/50 p-3"
    >
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h2 className="whitespace-nowrap font-heading text-base">
          {title} <span className="text-ink-muted">{count}</span>
        </h2>
        {onChaseAll !== undefined && count > 0 && (
          <Button size="sm" className="whitespace-nowrap" onClick={onChaseAll}>
            Chase all ({count})
          </Button>
        )}
      </div>
      <div
        className={`flex flex-col gap-3 ${scrollable ? 'max-h-[52rem] overflow-y-auto pr-1' : ''}`}
      >
        {children}
      </div>
    </section>
  );
}
