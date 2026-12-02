import { Badge, Button, DataTable, Field, Input } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { ProspectStatus, SourceChips } from './sourcing-ui';

export default function ProspectsPage() {
  const scope = usePrivateApi();
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const list = useQuery(
    scope.query(['sourcing', 'prospects', applied], (rpc, signal) =>
      rpc.outreach.prospects.query(applied ? { search: applied } : {}, { signal }),
    ),
  );
  const rows = list.data?.items ?? [];
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          setApplied(search.trim());
        }}
      >
        <div className="w-full max-w-xs">
          <Field label="Search by name">
            <Input value={search} onChange={(event) => setSearch(event.target.value)} />
          </Field>
        </div>
        <Button type="submit">Search</Button>
        <Button onClick={() => void list.refetch()}>Refresh</Button>
      </form>
      {list.data && (
        <p>
          {list.data.totals.people} people; {list.data.totals.mergedIds} IDs merged into another
          person (they still resolve).
        </p>
      )}
      <DataTable
        label="Prospects"
        rows={rows}
        status={list.isError ? 'error' : list.isPending ? 'loading' : 'ready'}
        error={{ message: describeProblem(list.error).message, onRetry: () => list.refetch() }}
        empty={{ title: applied ? 'No prospects match.' : 'No prospects yet.' }}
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
