import { ArrowDown, ArrowUp, ChevronDown, ChevronsUpDown } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button, ButtonLink } from './button.js';
import { cn } from './cn.js';
import { DropdownMenu, type MenuItem } from './dropdown-menu.js';
import { EmptyState, ErrorState, Skeleton, type EmptyStateProps } from './feedback.js';
import { Select } from './input.js';
import { BaseLink } from './link.js';

export type SortState = { columnId: string; direction: 'asc' | 'desc' };

export type DataTableColumn<Row> = {
  id: string;
  header: string;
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

export type DataTableProps<Row> = {
  /** What the table lists, such as "Applicants". Read out by screen readers. */
  label: string;
  /** The first column names the row, so use something like the person's name. */
  columns: readonly DataTableColumn<Row>[];
  /** Already sorted and cut to one page. The table never reorders rows. */
  rows: readonly Row[];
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
  className?: string;
};

const cellStyles = 'px-cell-x py-1 md:py-cell-y';

/**
 * A table on wide screens, and a list of cards on narrow ones. Both come from the same HTML, with
 * explicit ARIA roles, because some browsers drop table roles when CSS changes `display`.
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
  className,
}: DataTableProps<Row>) {
  const loading = status === 'loading';
  const hasRows = rows.length > 0;
  const lastPage = pagination
    ? Math.max(1, Math.ceil(pagination.totalRows / pagination.pageSize))
    : 1;
  const pastLastPage =
    pagination !== undefined && pagination.totalRows > 0 && pagination.page > lastPage;

  let body: ReactNode;
  if (status === 'error') {
    body = <ErrorState message={error.message} onRetry={error.onRetry} />;
  } else if (!hasRows && !loading && pastLastPage) {
    body = (
      <EmptyState
        titleAs="p"
        title="This page is empty"
        description="The list is shorter than it was."
        action={
          <Button onClick={() => pagination.onPageChange(lastPage)}>Go to the last page</Button>
        }
      />
    );
  } else if (!hasRows && !loading) {
    body = <EmptyState titleAs="p" {...empty} />;
  } else {
    body = (
      <>
        {onSortChange && <MobileSort columns={columns} sort={sort} onSortChange={onSortChange} />}
        <div className="overflow-x-auto">
          <table
            role="table"
            aria-label={label}
            aria-busy={loading || undefined}
            className="block w-full border-collapse text-left md:table"
          >
            <thead role="rowgroup" className="hidden bg-subtle md:table-header-group">
              <tr role="row" className="border-b border-line">
                {columns.map((column) => (
                  <HeaderCell
                    key={column.id}
                    column={column}
                    sort={sort}
                    onSortChange={onSortChange}
                  />
                ))}
                {rowActions && (
                  <th role="columnheader" scope="col" className={cellStyles}>
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody role="rowgroup" className="block md:table-row-group">
              {hasRows
                ? rows.map((row) => (
                    <tr
                      key={getRowId(row)}
                      role="row"
                      className="block border-b border-line py-3 last:border-b-0 hover:bg-subtle md:table-row md:py-0"
                    >
                      {columns.map((column, index) =>
                        index === 0 ? (
                          <th
                            key={column.id}
                            role="rowheader"
                            scope="row"
                            className={cn(
                              cellStyles,
                              'block font-medium wrap-anywhere md:table-cell md:wrap-break-word',
                            )}
                          >
                            {getRowHref ? (
                              <BaseLink
                                href={getRowHref(row)}
                                className="rounded-sm text-ink underline decoration-brand-grey underline-offset-4 hover:decoration-ink"
                              >
                                {column.cell(row)}
                              </BaseLink>
                            ) : (
                              column.cell(row)
                            )}
                          </th>
                        ) : (
                          <td
                            key={column.id}
                            role="cell"
                            // On narrow screens, CSS shows this beside the value.
                            data-label={column.header}
                            className={cn(
                              cellStyles,
                              'flex justify-between gap-4 before:shrink-0 before:text-ink-muted before:content-[attr(data-label)]',
                              'md:table-cell md:before:content-none',
                            )}
                          >
                            <div
                              className={cn(
                                'min-w-0 text-right wrap-anywhere md:wrap-break-word',
                                column.align === 'right' ? 'tabular-nums' : 'md:text-left',
                                column.noWrap && 'md:whitespace-nowrap',
                              )}
                            >
                              {column.cell(row)}
                            </div>
                          </td>
                        ),
                      )}
                      {rowActions && (
                        <td
                          role="cell"
                          className={cn(cellStyles, 'block md:table-cell md:text-right')}
                        >
                          <RowActions actions={rowActions(row)} rowLabel={getRowLabel(row)} />
                        </td>
                      )}
                    </tr>
                  ))
                : Array.from({ length: Math.min(pagination?.pageSize ?? 5, 5) }, (_, index) => (
                    <tr
                      key={index}
                      role="row"
                      aria-hidden="true"
                      className="block border-b border-line py-3 last:border-b-0 md:table-row md:py-0"
                    >
                      {[...columns, ...(rowActions ? [null] : [])].map((column, cell) => (
                        <td
                          key={column?.id ?? 'actions'}
                          role="cell"
                          className={cn(cellStyles, 'block md:table-cell')}
                        >
                          <Skeleton className={cell === 0 ? 'w-3/4' : 'w-1/2'} />
                        </td>
                      ))}
                    </tr>
                  ))}
            </tbody>
          </table>
        </div>
      </>
    );
  }

  return (
    <div className={cn('relative min-w-0 rounded-lg border border-line bg-canvas', className)}>
      {/* Always in the page, so screen readers notice when its text changes. */}
      <p role="status" className="sr-only">
        {loading && (hasRows ? `Updating ${label}` : `Loading ${label}`)}
      </p>
      {loading && hasRows && (
        <div
          aria-hidden="true"
          className="absolute inset-x-0 top-0 h-0.5 rounded-full bg-brand-emerald motion-safe:animate-pulse"
        />
      )}
      {body}
      {pagination && pagination.totalRows > 0 && !pastLastPage && status !== 'error' && (
        <Pagination label={label} lastPage={lastPage} {...pagination} />
      )}
    </div>
  );
}

function HeaderCell<Row>({
  column,
  sort,
  onSortChange,
}: {
  column: DataTableColumn<Row>;
  sort: SortState | null;
  onSortChange: ((sort: SortState) => void) | undefined;
}) {
  const className = cn(
    cellStyles,
    'text-sm font-medium whitespace-nowrap text-ink-muted',
    column.align === 'right' && 'text-right',
  );
  if (!column.sortable || !onSortChange) {
    return (
      <th role="columnheader" scope="col" className={className}>
        {column.header}
      </th>
    );
  }

  const direction = sort?.columnId === column.id ? sort.direction : null;
  const Icon = direction === null ? ChevronsUpDown : direction === 'asc' ? ArrowUp : ArrowDown;
  const ariaSort = direction === null ? 'none' : direction === 'asc' ? 'ascending' : 'descending';
  return (
    <th role="columnheader" scope="col" aria-sort={ariaSort} className={className}>
      <button
        type="button"
        onClick={() =>
          onSortChange({ columnId: column.id, direction: direction === 'asc' ? 'desc' : 'asc' })
        }
        className={cn(
          'inline-flex min-h-6 items-center gap-1 rounded-sm hover:text-ink',
          direction !== null && 'text-ink',
        )}
      >
        {column.header}
        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      </button>
    </th>
  );
}

/** Sorting for narrow screens, where the column headers are hidden. */
function MobileSort<Row>({
  columns,
  sort,
  onSortChange,
}: {
  columns: readonly DataTableColumn<Row>[];
  sort: SortState | null;
  onSortChange: (sort: SortState) => void;
}) {
  const options = columns
    .filter((column) => column.sortable)
    .flatMap((column) =>
      (['asc', 'desc'] as const).map((direction) => ({
        value: `${column.id}:${direction}`,
        label: `${column.header}, ${direction === 'asc' ? 'ascending' : 'descending'}`,
        sort: { columnId: column.id, direction },
      })),
    );
  if (options.length === 0) return null;

  return (
    <div className="border-b border-line p-3 md:hidden">
      <Select
        aria-label="Sort by"
        placeholder="Sort by…"
        options={options.map(({ value, label }) => ({ value, label }))}
        value={sort ? `${sort.columnId}:${sort.direction}` : ''}
        onChange={(event) => {
          const option = options.find((candidate) => candidate.value === event.target.value);
          if (option) onSortChange(option.sort);
        }}
      />
    </div>
  );
}

function RowActions({ actions, rowLabel }: { actions: readonly MenuItem[]; rowLabel: string }) {
  const [first, ...others] = actions;
  if (!first) return null;

  if (others.length > 0) {
    return (
      <DropdownMenu
        items={actions}
        trigger={
          <Button size="sm" aria-label={`Actions for ${rowLabel}`}>
            Actions
            <ChevronDown aria-hidden="true" />
          </Button>
        }
      />
    );
  }

  const shared = {
    size: 'sm',
    icon: first.icon,
    'aria-label': `${first.label} ${rowLabel}`,
    className: first.tone === 'danger' ? 'text-danger' : undefined,
  } as const;
  if (first.href !== undefined && !first.disabled) {
    return (
      <ButtonLink {...shared} href={first.href}>
        {first.label}
      </ButtonLink>
    );
  }
  return (
    <Button {...shared} disabled={first.disabled} onClick={() => first.onSelect?.()}>
      {first.label}
    </Button>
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
      className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-cell-x py-2 text-sm text-ink-muted"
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
