import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';
import { cn } from './cn.js';
import { BaseLink } from './link.js';
import { isNavGroup, type NavEntry, type NavItem } from './nav-tree.js';

function readOpen(storageKey: string | undefined): string[] {
  if (storageKey === undefined) return [];
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(saved) ? saved.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function writeOpen(storageKey: string | undefined, open: ReadonlySet<string>) {
  if (storageKey === undefined) return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify([...open]));
  } catch {
    // Private windows can refuse storage. The menu still works; it just forgets.
  }
}

/**
 * Which groups are open. The group holding the current page opens whenever that page changes, and
 * the rest is remembered in `localStorage` under `storageKey`.
 */
export function useNavGroups(entries: readonly NavEntry[], storageKey?: string) {
  const activeGroup = entries.find(
    (entry) => isNavGroup(entry) && entry.items.some((item) => item.active),
  )?.label;
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set([...readOpen(storageKey), ...(activeGroup === undefined ? [] : [activeGroup])]),
  );
  const [openedFor, setOpenedFor] = useState(activeGroup);
  if (openedFor !== activeGroup) {
    setOpenedFor(activeGroup);
    if (activeGroup !== undefined && !open.has(activeGroup)) {
      setOpen(new Set([...open, activeGroup]));
    }
  }
  useEffect(() => writeOpen(storageKey, open), [storageKey, open]);
  const toggle = useCallback((label: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(label)) next.add(label);
      return next;
    });
  }, []);
  return { open, toggle };
}

export type SideNavProps = {
  entries: readonly NavEntry[];
  open: ReadonlySet<string>;
  onToggle: (label: string) => void;
  /** Called when a link is chosen, such as to close the phone menu. */
  onChoose?: () => void;
};

/**
 * The menu: links, and headings that open and close a list of links. Each heading is a button
 * with `aria-expanded` (the disclosure pattern), so Tab, Enter and Space are all it needs.
 */
export function SideNav({ entries, open, onToggle, onChoose }: SideNavProps) {
  const idBase = useId();
  return (
    // Safari ignores lists without bullets unless the role is written out.
    <ul role="list" className="flex flex-col gap-0.5">
      {entries.map((entry, index) => {
        if (!isNavGroup(entry)) {
          return (
            <li key={entry.href}>
              <NavLink item={entry} onChoose={onChoose} />
            </li>
          );
        }
        const expanded = open.has(entry.label);
        const listId = `${idBase}-group-${index}`;
        const holdsCurrent = entry.items.some((item) => item.active);
        const counts = entry.items.flatMap((item) =>
          item.count === undefined ? [] : [item.count],
        );
        const total = counts.length === 0 ? undefined : counts.reduce((a, b) => a + b, 0);
        return (
          <li key={entry.label} className="flex flex-col gap-0.5">
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={listId}
              onClick={() => onToggle(entry.label)}
              className={cn(
                'flex min-h-9 w-full items-center gap-2 rounded-md px-3 text-left text-button text-ink-muted transition-colors duration-150 hover:bg-hover hover:text-ink pointer-coarse:min-h-11',
                holdsCurrent && !expanded && 'font-medium text-ink',
              )}
            >
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  'size-4 shrink-0 transition-transform duration-150 motion-reduce:transition-none',
                  expanded && 'rotate-90',
                )}
              />
              <span className="min-w-0 truncate">{entry.label}</span>
              {!expanded && total !== undefined && (
                <>
                  {' '}
                  <span className="ml-auto text-xs text-ink-muted tabular-nums">{total}</span>
                </>
              )}
            </button>
            <ul
              id={listId}
              role="list"
              aria-label={entry.label}
              hidden={!expanded}
              className="ml-5 flex flex-col gap-0.5 border-l border-line pl-2"
            >
              {entry.items.map((item) => (
                <li key={item.href}>
                  <NavLink item={item} onChoose={onChoose} />
                </li>
              ))}
            </ul>
          </li>
        );
      })}
    </ul>
  );
}

function NavLink({ item, onChoose }: { item: NavItem; onChoose?: (() => void) | undefined }) {
  return (
    <BaseLink
      href={item.href}
      aria-current={item.active ? 'page' : undefined}
      onClick={onChoose}
      className={cn(
        'flex min-h-9 items-center gap-2.5 rounded-md px-3 text-button text-ink-muted transition-colors duration-150 hover:bg-hover hover:text-ink pointer-coarse:min-h-11 [&_svg]:size-4 [&_svg]:shrink-0',
        item.active && 'bg-hover font-medium text-ink',
      )}
    >
      {item.icon}
      <span className="min-w-0 truncate">{item.label}</span>
      {item.count !== undefined && (
        <>
          {' '}
          <span className="ml-auto text-xs text-ink-muted tabular-nums">{item.count}</span>
        </>
      )}
    </BaseLink>
  );
}
