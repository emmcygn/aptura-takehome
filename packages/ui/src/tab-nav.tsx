import { cn } from './cn.js';
import { BaseLink } from './link.js';

export type TabLink = { label: string; href: string; active?: boolean; count?: number };

export type TabNavProps = {
  /** What the tabs are for, such as "Outreach". Read out by screen readers. */
  label: string;
  items: readonly TabLink[];
  className?: string;
};

/**
 * Sibling pages as a row of tabs. Each tab is a link to its own route, so it can be opened in a new
 * tab, shared and reached with Back. Use `Tabs` instead for panels on one page.
 */
export function TabNav({ label, items, className }: TabNavProps) {
  return (
    <nav aria-label={label} className={className}>
      <ul
        role="list"
        className="flex gap-5 overflow-x-auto overflow-y-hidden border-b border-line px-0.5 pt-1"
      >
        {items.map((item) => (
          <li key={item.href} className="flex shrink-0">
            <BaseLink
              href={item.href}
              aria-current={item.active ? 'page' : undefined}
              className={cn(
                '-mb-px flex h-control items-center gap-1.5 rounded-t-sm border-b-2 border-transparent text-button font-medium text-ink-muted transition-colors duration-150 hover:text-ink focus-visible:-outline-offset-2',
                item.active && 'border-ink text-ink',
              )}
            >
              {item.label}
              {item.count !== undefined && (
                <>
                  {' '}
                  <span className="font-normal text-ink-muted tabular-nums">{item.count}</span>
                </>
              )}
            </BaseLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}
