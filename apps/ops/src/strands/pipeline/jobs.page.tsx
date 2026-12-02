import {
  Badge,
  Button,
  ButtonLink,
  DataTable,
  Field,
  Select,
  formatPay,
  type BadgeTone,
} from '@aptura/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';

const STATUSES = [
  { value: '', label: 'All jobs' },
  { value: 'draft', label: 'Drafts' },
  { value: 'published', label: 'Published' },
  { value: 'closed', label: 'Closed' },
];
const TONES: Record<string, BadgeTone> = {
  draft: 'neutral',
  published: 'success',
  closed: 'warning',
};
const LABELS: Record<string, string> = { draft: 'Draft', published: 'Published', closed: 'Closed' };

function payText(pay: Parameters<typeof formatPay>[0]): string {
  if (pay === null) return 'Not listed';
  try {
    return formatPay(pay);
  } catch {
    return 'Pay needs checking';
  }
}

export default function Page() {
  const { rpc } = usePrivateApi();
  const [status, setStatus] = useState('');
  const jobs = useInfiniteQuery({
    queryKey: ['jobs', 'opsList', status],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      rpc.jobs.opsList.query(
        {
          limit: 25,
          ...(status === '' ? {} : { status: status as 'draft' | 'published' | 'closed' }),
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        { signal },
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = jobs.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="w-full max-w-xs">
          <Field label="Show">
            <Select
              value={status}
              options={STATUSES}
              onChange={(event) => setStatus(event.target.value)}
            />
          </Field>
        </div>
        <ButtonLink href="/jobs/new" variant="primary">
          New job
        </ButtonLink>
      </div>
      <DataTable
        label="Jobs"
        rows={rows}
        status={jobs.isError ? 'error' : jobs.isPending ? 'loading' : 'ready'}
        error={{ message: describeProblem(jobs.error).message, onRetry: () => jobs.refetch() }}
        empty={{
          title: status === '' ? 'There are no jobs yet.' : 'No jobs match this filter.',
          description: status === '' ? 'Create a job to start taking applications.' : undefined,
          action:
            status === '' ? (
              <ButtonLink href="/jobs/new" variant="primary">
                New job
              </ButtonLink>
            ) : undefined,
        }}
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.title}
        getRowHref={(row) => `/jobs/${row.id}`}
        columns={[
          { id: 'title', header: 'Job', cell: (row) => row.title },
          {
            id: 'project',
            header: 'Project',
            cell: (row) => row.project?.name ?? <Badge tone="info">Always open: talent pool</Badge>,
          },
          {
            id: 'status',
            header: 'Status',
            cell: (row) => (
              <Badge tone={TONES[row.status] ?? 'neutral'}>
                {LABELS[row.status] ?? row.status}
              </Badge>
            ),
          },
          { id: 'pay', header: 'Pay', cell: (row) => payText(row.pay) },
          {
            id: 'applications',
            header: 'Applications',
            align: 'right',
            cell: (row) => row.applicationCount,
          },
          { id: 'revision', header: 'Revision', align: 'right', cell: (row) => row.revision },
        ]}
      />
      {jobs.hasNextPage && (
        <div>
          <Button loading={jobs.isFetchingNextPage} onClick={() => jobs.fetchNextPage()}>
            Show more jobs
          </Button>
        </div>
      )}
    </div>
  );
}
