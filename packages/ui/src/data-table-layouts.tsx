import { ArrowDown, ArrowUp, ChevronDown, ChevronsUpDown } from 'lucide-react';
import { Button, ButtonLink } from './button.js';
import { cn } from './cn.js';
import type { DataTableColumn, DataTableProps, SortState } from './data-table.js';
import { DropdownMenu, type MenuItem } from './dropdown-menu.js';
import { Skeleton } from './feedback.js';
import { Select } from './input.js';
import { BaseLink } from './link.js';

/** What both layouts need. With no rows, they show placeholders. */
type LayoutProps<Row> = Pick<
  DataTableProps<Row>,
  | 'label'
  | 'columns'
  | 'rows'
  | 'getRowId'
  | 'getRowLabel'
  | 'getRowHref'
  | 'rowActions'
  | 'onSortChange'
> & { sort: SortState | null; loading: boolean; placeholderCount: number };

const cellStyles = 'px-cell-x py-cell-y';

/** A real table, for wide screens. */
export function WideTable<Row>({
  label,
  columns,
  rows,
  getRowId,
  getRowLabel,
  getRowHref,
  rowActions,
  sort,
  onSortChange,
  loading,
  placeholderCount,
}: LayoutProps<Row>) {
  return (
    <div className="overflow-x-auto">
      <table
        aria-label={label}
        aria-busy={loading || undefined}
        className="w-full border-collapse text-left"
      >
        <thead className="bg-subtle">
          <tr className="border-b border-line">
            {columns.map((column) => (
              <HeaderCell key={column.id} column={column} sort={sort} onSortChange={onSortChange} />
            ))}
            {rowActions && (
              <th scope="col" className={cellStyles}>
                <span className="sr-only">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={getRowId(row)}
              data-row-id={getRowId(row)}
              tabIndex={-1}
              className="border-b border-line last:border-b-0 hover:bg-subtle"
            >
              {columns.map((column, index) =>
                index === 0 ? (
                  <th
                    key={column.id}
                    data-column-id={column.id}
                    scope="row"
                    className={cn(cellStyles, 'font-medium wrap-break-word')}
                  >
                    <RowName row={row} column={column} getRowHref={getRowHref} />
                  </th>
                ) : (
                  <td
                    key={column.id}
                    data-column-id={column.id}
                    className={cn(
                      cellStyles,
                      'wrap-break-word',
                      column.align === 'right' && 'text-right tabular-nums',
                      column.noWrap && 'whitespace-nowrap',
                    )}
                  >
                    {column.cell(row)}
                  </td>
                ),
              )}
              {rowActions && (
                <td className={cn(cellStyles, 'text-right')}>
                  <RowActions actions={rowActions(row)} rowLabel={getRowLabel(row)} />
                </td>
              )}
            </tr>
          ))}
          {rows.length === 0 &&
            Array.from({ length: placeholderCount }, (_, index) => (
              <tr key={index} aria-hidden="true" className="border-b border-line last:border-b-0">
                {[...columns, ...(rowActions ? [null] : [])].map((column, cell) => (
                  <td key={column?.id ?? 'actions'} className={cellStyles}>
                    <Skeleton className={cell === 0 ? 'w-3/4' : 'w-1/2'} />
                  </td>
                ))}
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A list, for narrow screens. Each column name is real text next to its value, so screen readers
 * always read both. A table restyled as cards cannot be relied on for that.
 */
export function NarrowList<Row>({
  label,
  columns,
  rows,
  getRowId,
  getRowLabel,
  getRowHref,
  rowActions,
  sort,
  onSortChange,
  loading,
  placeholderCount,
}: LayoutProps<Row>) {
  if (rows.length === 0) {
    return (
      <div aria-hidden="true">
        {Array.from({ length: placeholderCount }, (_, index) => (
          <div
            key={index}
            className="flex flex-col gap-2 border-b border-line px-cell-x py-4 last:border-b-0"
          >
            <Skeleton className="w-3/4" />
            <Skeleton className="w-1/2" />
          </div>
        ))}
      </div>
    );
  }

  return (
    <>
      {onSortChange && <SortSelect columns={columns} sort={sort} onSortChange={onSortChange} />}
      {/* Safari ignores lists without bullets unless the role is written out. */}
      <ul role="list" aria-label={label} aria-busy={loading || undefined}>
        {rows.map((row) => (
          <li
            key={getRowId(row)}
            data-row-id={getRowId(row)}
            tabIndex={-1}
            className="flex flex-col gap-3 border-b border-line px-cell-x py-4 last:border-b-0"
          >
            <dl className="flex flex-col gap-2">
              {columns.map((column, index) =>
                index === 0 ? (
                  <div key={column.id} data-column-id={column.id}>
                    {/* Looks like the card's title, so its column name is for screen readers only. */}
                    <dt className="sr-only">{column.header}</dt>
                    <dd className="font-medium wrap-anywhere">
                      <RowName row={row} column={column} getRowHref={getRowHref} />
                    </dd>
                  </div>
                ) : (
                  <div
                    key={column.id}
                    data-column-id={column.id}
                    className="flex justify-between gap-4"
                  >
                    <dt className="shrink-0 text-ink-muted">{column.header}</dt>
                    <dd
                      className={cn(
                        'min-w-0 text-right wrap-anywhere',
                        column.align === 'right' && 'tabular-nums',
                      )}
                    >
                      {column.cell(row)}
                    </dd>
                  </div>
                ),
              )}
            </dl>
            {rowActions && <RowActions actions={rowActions(row)} rowLabel={getRowLabel(row)} />}
          </li>
        ))}
      </ul>
    </>
  );
}

function RowName<Row>({
  row,
  column,
  getRowHref,
}: {
  row: Row;
  column: DataTableColumn<Row>;
  getRowHref: ((row: Row) => string) | undefined;
}) {
  if (!getRowHref) return column.cell(row);
  return (
    <BaseLink
      href={getRowHref(row)}
      data-focus-id="row-name"
      className="rounded-sm text-ink underline decoration-brand-grey underline-offset-4 hover:decoration-ink"
    >
      {column.cell(row)}
    </BaseLink>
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
      <th scope="col" className={className}>
        {column.header}
      </th>
    );
  }

  const direction = sort?.columnId === column.id ? sort.direction : null;
  const Icon = direction === null ? ChevronsUpDown : direction === 'asc' ? ArrowUp : ArrowDown;
  const ariaSort = direction === null ? 'none' : direction === 'asc' ? 'ascending' : 'descending';
  return (
    <th scope="col" aria-sort={ariaSort} className={className}>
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

/** Sorting for the narrow layout, which has no column headers. */
function SortSelect<Row>({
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
    <div className="border-b border-line p-3">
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
          <Button
            size="sm"
            data-focus-id="row-menu"
            aria-label={`Actions for ${rowLabel}`}
            className="w-fit"
          >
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
    'data-focus-id': `row-action:${first.href ?? first.label}`,
    className: cn('w-fit', first.tone === 'danger' && 'text-danger'),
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
