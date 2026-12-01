import { Tabs as RadixTabs } from 'radix-ui';
import type { ReactNode } from 'react';
import { cn } from './cn.js';

export type TabItem<Value extends string> = {
  value: Value;
  label: string;
  /** A number shown after the label, such as how many items the tab has. */
  count?: number;
  content: ReactNode;
};

export type TabsProps<Value extends string> = {
  /** What the tabs are for. Read out by screen readers. */
  label: string;
  items: readonly TabItem<Value>[];
  /** Pass both of these to control the tabs, for example from the URL. */
  value?: Value;
  onValueChange?: (value: Value) => void;
  className?: string;
};

/** Switches between panels on one page. The first tab is open by default. */
export function Tabs<Value extends string>({
  label,
  items,
  value,
  onValueChange,
  className,
}: TabsProps<Value>) {
  return (
    <RadixTabs.Root
      {...(value === undefined ? { defaultValue: items[0]?.value } : { value })}
      onValueChange={(next) => {
        const item = items.find((candidate) => candidate.value === next);
        if (item) onValueChange?.(item.value);
      }}
      className={cn('flex flex-col gap-stack', className)}
    >
      <RadixTabs.List
        aria-label={label}
        className="flex gap-1 overflow-x-auto overflow-y-hidden border-b border-line p-1 pb-0"
      >
        {items.map((item) => (
          <RadixTabs.Trigger
            key={item.value}
            value={item.value}
            className="flex h-control shrink-0 items-center gap-2 border-b-2 border-transparent px-3 font-medium text-ink-muted hover:text-ink focus-visible:-outline-offset-2 data-[state=active]:border-accent data-[state=active]:text-ink"
          >
            {item.label}
            {item.count !== undefined && (
              <>
                {' '}
                <span className="rounded-full bg-neutral-tint px-1.5 text-xs leading-5 text-neutral-ink tabular-nums">
                  {item.count}
                </span>
              </>
            )}
          </RadixTabs.Trigger>
        ))}
      </RadixTabs.List>
      {items.map((item) => (
        <RadixTabs.Content key={item.value} value={item.value}>
          {item.content}
        </RadixTabs.Content>
      ))}
    </RadixTabs.Root>
  );
}
