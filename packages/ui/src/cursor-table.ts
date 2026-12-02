import type { ReactNode } from 'react';
import type { DataTableProps } from './data-table.js';
import type { LoadMoreBarProps } from './table-toolbar.js';
import { formatShowing, type CursorQuery } from './use-cursor-query.js';

/**
 * The `DataTable` props for a `useCursorQuery` list: rows, loading and error states, and the
 * "Showing X of Y · Load more" footer. Spread them into the table.
 */
export function cursorTableProps<Row>(
  query: CursorQuery<Row>,
  describe: (error: unknown) => ReactNode,
  options: { loadMoreLabel?: string } = {},
): Pick<DataTableProps<Row>, 'rows' | 'status' | 'error' | 'loadMore'> {
  return {
    rows: query.items,
    status: query.status,
    error: { message: describe(query.error), onRetry: query.reload },
    loadMore: {
      hasMore: query.hasMore,
      loading: query.loadingMore,
      onLoadMore: query.loadMore,
      summary: formatShowing(query.items.length, query.total),
      error: query.moreError ? describe(query.moreError) : undefined,
      ...(options.loadMoreLabel === undefined ? {} : { label: options.loadMoreLabel }),
    },
  };
}

/** The `LoadMoreBar` props for a `useCursorQuery` list of cards. */
export function cursorBarProps<Row>(
  query: CursorQuery<Row>,
  label: string,
  describe: (error: unknown) => ReactNode,
): LoadMoreBarProps {
  return {
    label,
    hasMore: query.hasMore,
    loading: query.loadingMore,
    onLoadMore: query.loadMore,
    summary: formatShowing(query.items.length, query.total),
    error: query.moreError ? describe(query.moreError) : undefined,
  };
}
