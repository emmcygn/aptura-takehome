import { useState, type ReactNode } from 'react';
import { Button } from './button.js';
import { cn } from './cn.js';
import { NarrowList, WideTable } from './data-table-layouts.js';
import type { MenuItem } from './dropdown-menu.js';
import { EmptyState, ErrorState, type EmptyStateProps } from './feedback.js';
import { KeepRowFocus } from './use-keep-row-focus.js';
import { useMediaQuery } from './use-media-query.js';

export type SortState = { columnId: string; direction: 'asc' | 'desc' };

export type DataTableColumn<Row> = {
  id: string;
  /** Also shown beside each value on narrow screens, except in the first column. */
  header: string;
  /** Give custom controls a stable `data-focus-id` unique within the row to restore focus on resize. */
  cell: (row: Row) => ReactNode;
  /** Only has an effect when the table has `onSortChange`. */
  sortable?: boolean;
  /** Use `right` for numbers. */
  align?: 'left' | 'right';
  /** Keeps short values, such as dates, on one line in the wide layout. */
  noWrap?: boolean;
};

export type DataTablePagination = {
  /** Starts at 1. */
  page: number;
  pageSize: number;
  totalRows: number;
  onPageChange: (page: number) => void;
};

/** A "Load more" footer for server-paged (cursor) lists. See `useCursorQuery`. */
export type DataTableLoadMore = {
  hasMore: boolean;
  loading: boolean;
  onLoadMore: () => void;
  /** Such as "Showing 50 of 1,234". */
  summary?: string;
  /** Set when the last "load more" failed; the rows already shown stay. */
  error?: ReactNode;
  /** The button text. Defaults to "Load more". */
  label?: string;
};

export type DataTableProps<Row> = {
  /** What the table lists, such as "Applicants". Read out by screen readers. */
  label: string;
  /** The first column names the row, so use something like the person's name. */
  columns: readonly DataTableColumn<Row>[];
  /** Already sorted and cut to one page. The table never reorders rows. */
  rows: readonly Row[];
  /** A stable, unique ID for each row, used to keep focus on the same record. */
  getRowId: (row: Row) => string;
  /** A short name for the row, used in labels such as "Review Ada Lovelace". */
  getRowLabel: (row: Row) => string;
  /** Turns the first column into a link. */
  getRowHref?: (row: Row) => string;
  /** One action shows as a button; several show as a menu. */
  rowActions?: (row: Row) => readonly MenuItem[];
  /** While `loading`, any rows you pass stay visible. `error` replaces them. */
  status?: 'ready' | 'loading' | 'error';
  empty?: Pick<EmptyStateProps, 'title' | 'description' | 'action'>;
  error?: { message: ReactNode; onRetry?: () => unknown };
  sort?: SortState | null;
  onSortChange?: (sort: SortState) => void;
  pagination?: DataTablePagination;
  loadMore?: DataTableLoadMore;
  className?: string;
};

/** Tailwind's `md` breakpoint. */
const WIDE_ENOUGH_FOR_TABLE = '(min-width: 48rem)';

/**
 * A table on wide screens, and a list on narrow ones. Only one is on the page at a time, so
 * crossing the breakpoint resets any state kept inside cells.
 */
export function DataTable<Row>({
  label,
  columns,
  rows,
  getRowId,
  getRowLabel,
  getRowHref,
  rowActions,
  status = 'ready',
  empty = { title: 'Nothing to show yet' },
  error = { message: 'We could not load this list.' },
  sort = null,
  onSortChange,
  pagination,
  loadMore,
  className,
}: DataTableProps<Row>) {
  const isWide = useMediaQuery(WIDE_ENOUGH_FOR_TABLE, true);
  const loading = status === 'loading';
  const hasRows = rows.length > 0;

  // Chosen once per refresh. If it changed as rows arrived, screen readers would read it twice.
  const [loadingText, setLoadingText] = useState<string | null>(null);
  if (loading && loadingText === null) setLoadingText(hasRows ? 'Updating…' : 'Loading…');
  if (!loading && loadingText !== null) setLoadingText(null);

  const lastPage = pagination
    ? Math.max(1, Math.ceil(pagination.totalRows / pagination.pageSize))
    : 1;
  const pastLastPage =
    pagination !== undefined && pagination.totalRows > 0 && pagination.page > lastPage;

  // The table already has a frame, so its messages drop their own.
  const inTable = 'rounded-none border-0';
  let body: ReactNode;
  if (status === 'error') {
    body = <ErrorState className={inTable} message={error.message} onRetry={error.onRetry} />;
  } else if (!hasRows && !loading && pastLastPage) {
    body = (
      <EmptyState
        className={inTable}
        titleAs="p"
        title="This page is empty"
        description="The list is shorter than it was."
        action={
          <Button onClick={() => pagination.onPageChange(lastPage)}>Go to the last page</Button>
        }
      />
    );
  } else if (!hasRows && !loading) {
    body = <EmptyState className={inTable} titleAs="p" {...empty} />;
  } else {
    const Layout = isWide ? WideTable : NarrowList;
    body = (
      <Layout
        label={label}
        columns={columns}
        rows={rows}
        getRowId={getRowId}
        getRowLabel={getRowLabel}
        getRowHref={getRowHref}
        rowActions={rowActions}
        sort={sort}
        onSortChange={onSortChange}
        loading={loading}
        placeholderCount={Math.min(pagination?.pageSize ?? 5, 5)}
      />
    );
  }

  return (
    <KeepRowFocus
      layout={isWide}
      label={label}
      className={cn('relative min-w-0 rounded-xl border border-line bg-canvas', className)}
    >
      {/* Always in the page, so screen readers notice when its text changes. It sits over the top
          edge, so showing it never moves the table. */}
      <p
        role="status"
        className={cn(
          'pointer-events-none absolute -top-3 right-4 z-10 rounded-md text-xs font-medium',
          loadingText !== null && 'bg-info-tint px-2 py-0.5 text-info-ink',
        )}
      >
        {loadingText}
      </p>
      {body}
      {pagination && pagination.totalRows > 0 && !pastLastPage && status !== 'error' && (
        <Pagination label={label} lastPage={lastPage} {...pagination} />
      )}
      {loadMore && hasRows && status !== 'error' && (
        <LoadMoreFooter tableLabel={label} {...loadMore} />
      )}
    </KeepRowFocus>
  );
}

function LoadMoreFooter({
  tableLabel,
  hasMore,
  loading,
  onLoadMore,
  summary,
  error,
  label,
}: DataTableLoadMore & { tableLabel: string }) {
  const buttonText = label ?? 'Load more';
  return (
    <nav
      aria-label={`More ${tableLabel.toLowerCase()}`}
      className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-cell-x py-2 text-[0.8125rem] text-ink-muted"
    >
      <span className="tabular-nums" aria-live="polite">
        {summary}
      </span>
      {error && (
        <span role="alert" className="text-danger-ink">
          {error}
        </span>
      )}
      {hasMore && (
        <Button size="sm" loading={loading} loadingLabel="Loading…" onClick={onLoadMore}>
          {buttonText}
        </Button>
      )}
    </nav>
  );
}

function Pagination({
  label,
  page,
  pageSize,
  totalRows,
  lastPage,
  onPageChange,
}: DataTablePagination & { label: string; lastPage: number }) {
  const start = (page - 1) * pageSize + 1;
  const end = Math.min(page * pageSize, totalRows);

  return (
    <nav
      aria-label={`${label} pages`}
      className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-cell-x py-2 text-[0.8125rem] text-ink-muted"
    >
      <span className="tabular-nums">{`${start}–${end} of ${totalRows}`}</span>
      <div className="flex items-center gap-3">
        <span className="tabular-nums">{`Page ${page} of ${lastPage}`}</span>
        {/* aria-disabled rather than disabled, so focus stays here on the first and last page. */}
        <Button
          size="sm"
          aria-disabled={page <= 1}
          className="aria-disabled:border-line aria-disabled:text-ink-muted aria-disabled:hover:bg-canvas"
          onClick={() => onPageChange(page - 1)}
        >
          Previous
        </Button>
        <Button
          size="sm"
          aria-disabled={page >= lastPage}
          className="aria-disabled:border-line aria-disabled:text-ink-muted aria-disabled:hover:bg-canvas"
          onClick={() => onPageChange(page + 1)}
        >
          Next
        </Button>
      </div>
    </nav>
  );
}
