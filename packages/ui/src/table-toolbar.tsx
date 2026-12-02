import { Search } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from './button.js';
import { cn } from './cn.js';
import { Input } from './input.js';

export type FilterChipOption = { value: string; label: string; count?: number };

export type FilterChipsProps = {
  /** Names the group for screen readers, such as "Status". */
  label: string;
  options: readonly FilterChipOption[];
  /** `undefined` selects the "All" chip. */
  value: string | undefined;
  onChange: (value: string | undefined) => void;
  /** Leave out to hide the "All" chip (one option must then always be chosen). */
  allLabel?: string | null;
};

/** One-of-many filter chips. Each is a toggle button so the choice is read out. */
export function FilterChips({
  label,
  options,
  value,
  onChange,
  allLabel = 'All',
}: FilterChipsProps) {
  const chip = (optionValue: string | undefined, text: string, count?: number) => {
    const on = value === optionValue;
    return (
      <Button
        key={optionValue ?? '*'}
        size="sm"
        variant={on ? 'primary' : 'secondary'}
        aria-pressed={on}
        onClick={() => onChange(optionValue)}
      >
        {count === undefined ? text : `${text} (${new Intl.NumberFormat('en-GB').format(count)})`}
      </Button>
    );
  };
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {allLabel !== null && chip(undefined, allLabel)}
      {options.map((option) => chip(option.value, option.label, option.count))}
    </div>
  );
}

export type TableToolbarProps = {
  /** The search box. Its label is read out, and shown as the placeholder. */
  search?: { label: string; value: string; onChange: (text: string) => void };
  /** Filter chips, selects or anything else that narrows the list. */
  filters?: ReactNode;
  /** Usually `formatShowing(...)`. Announced politely when it changes. */
  summary?: ReactNode;
  /** Buttons that act on the list, such as Refresh. */
  actions?: ReactNode;
  className?: string;
};

/** The row above a table: search, filters, "Showing X of Y" and list actions. */
export function TableToolbar({ search, filters, summary, actions, className }: TableToolbarProps) {
  return (
    <div className={cn('flex flex-col gap-3', className)}>
      {(search || actions) && (
        <div className="flex flex-wrap items-center gap-3">
          {search && (
            <span className="relative w-full max-w-sm">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-muted"
              />
              <Input
                type="search"
                aria-label={search.label}
                placeholder={search.label}
                value={search.value}
                onChange={(event) => search.onChange(event.target.value)}
                className="pl-9"
              />
            </span>
          )}
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {filters}
      {summary !== undefined && (
        <p aria-live="polite" className="text-sm text-ink-muted tabular-nums">
          {summary}
        </p>
      )}
    </div>
  );
}

export type LoadMoreBarProps = {
  /** Names the bar for screen readers, such as "More held results". */
  label: string;
  /** Such as "Showing 25 of 40". */
  summary?: string;
  hasMore: boolean;
  loading: boolean;
  onLoadMore: () => void;
  error?: ReactNode;
  buttonLabel?: string;
};

/** "Showing X of Y" and "Load more" under a list of cards (tables get it from `DataTable`). */
export function LoadMoreBar({
  label,
  summary,
  hasMore,
  loading,
  onLoadMore,
  error,
  buttonLabel = 'Load more',
}: LoadMoreBarProps) {
  return (
    <nav aria-label={label} className="flex flex-wrap items-center gap-3 text-sm text-ink-muted">
      {summary && (
        <span className="tabular-nums" aria-live="polite">
          {summary}
        </span>
      )}
      {error && (
        <span role="alert" className="text-danger-ink">
          {error}
        </span>
      )}
      {hasMore && (
        <Button size="sm" loading={loading} loadingLabel="Loading…" onClick={onLoadMore}>
          {buttonLabel}
        </Button>
      )}
    </nav>
  );
}
