import { Button } from '@aptura/ui';
import type { ReactNode } from 'react';

export function PipelineColumn({
  title,
  count,
  onChaseAll,
  children,
}: {
  title: string;
  count: number;
  onChaseAll?: () => void;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={`${title}, ${count}`}
      className="flex w-[17rem] shrink-0 flex-col gap-3 rounded-xl border border-line bg-subtle/50 p-3"
    >
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-2">
        <h2 className="font-heading text-lg">
          {title} <span className="text-ink-muted">{count}</span>
        </h2>
        {onChaseAll !== undefined && count > 0 && (
          <Button onClick={onChaseAll}>Chase all ({count})</Button>
        )}
      </div>
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  );
}
