import {
  Badge,
  Button,
  cursorTableProps,
  DataTable,
  FilterChips,
  formatShowing,
  TableToolbar,
  useCursorQuery,
  useTableParams,
} from '@aptura/ui';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';
import { useUrlParams } from '../../url-params';
import { ProspectStatus, SourceChips } from './sourcing-ui';

type ProspectPage = Awaited<ReturnType<ApiScope['rpc']['outreach']['prospects']['query']>>;
type Status = NonNullable<
  Parameters<ApiScope['rpc']['outreach']['prospects']['query']>[0]
>['status'];

const STATUSES: readonly { value: NonNullable<Status>; label: string }[] = [
  { value: 'new', label: 'New' },
  { value: 'contacted', label: 'Contacted' },
  { value: 'replied', label: 'Replied' },
  { value: 'converted', label: 'Converted' },
  { value: 'do_not_contact', label: 'Do not contact' },
];

/** Ops: every person sourced, newest first, 50 at a time, with name search and status. */
export default function ProspectsPage() {
  const scope = usePrivateApi();
  const params = useTableParams(useUrlParams(), { filters: ['status'] });
  const [merged, setMerged] = useState<ProspectPage['mergedIds']>(null);
  const mergedNote = () =>
    merged && merged.count > 0
      ? `; ${merged.exact ? merged.count : `${merged.count}+`} IDs merged into another person (they still resolve)`
      : '';
  const status = STATUSES.find(({ value }) => value === params.filters.status)?.value;
  const list = useCursorQuery<ProspectPage['items'][number]>({
    key: ['sourcing', 'prospects', params.search, status],
    owner: scope,
    getId: (row) => row.id,
    fetchPage: async (cursor, signal) => {
      const page = await scope.rpc.outreach.prospects.query(
        { search: params.search, status, cursor },
        { signal },
      );
      if (cursor === undefined) setMerged(page.mergedIds);
      return page;
    },
  });
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <TableToolbar
        search={{
          label: 'Search by name',
          value: params.searchText,
          onChange: params.setSearch,
        }}
        actions={<Button onClick={list.reload}>Refresh</Button>}
        filters={
          <FilterChips
            label="Status"
            options={STATUSES}
            value={status}
            onChange={(value) => params.setFilter('status', value)}
          />
        }
        summary={
          list.status === 'ready'
            ? `${formatShowing(list.items.length, list.total)} people${mergedNote()}`
            : undefined
        }
      />
      <DataTable
        label="Prospects"
        {...cursorTableProps(list, (error) => describeProblem(error).message)}
        empty={{
          title: params.search || status ? 'No prospects match.' : 'No prospects yet.',
        }}
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.name}
        getRowHref={(row) => `/prospects/${row.id}`}
        columns={[
          {
            id: 'id',
            header: 'Prospect ID',
            noWrap: true,
            cell: (row) => <code>{row.displayId}</code>,
          },
          {
            id: 'name',
            header: 'Name',
            cell: (row) => (
              <span className="flex min-w-0 flex-col [overflow-wrap:anywhere]">
                <span>
                  {row.name}
                  {row.sources.length > 1 && ` (${row.sources.length} sources)`}
                </span>
                <span className="text-sm text-ink-muted">{row.headline ?? ''}</span>
              </span>
            ),
          },
          {
            id: 'sources',
            header: 'Sources',
            cell: (row) => <SourceChips sources={row.sources} />,
          },
          {
            id: 'status',
            header: 'Status',
            cell: (row) => (
              <span className="flex flex-wrap gap-1">
                <ProspectStatus status={row.status} />
                {row.possibleDuplicate && <Badge tone="warning">Possible duplicate</Badge>}
                {row.mergedCount > 0 && <Badge tone="info">{row.mergedCount + 1} IDs merged</Badge>}
              </span>
            ),
          },
        ]}
      />
    </div>
  );
}
