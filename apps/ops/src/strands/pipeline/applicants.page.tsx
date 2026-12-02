import { Button, EmptyState, ErrorState, Field, Select } from '@aptura/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import type { ApiScope } from '../../trpc';

type Row = Awaited<
  ReturnType<ApiScope['rpc']['applications']['opsList']['query']>
>['items'][number];
export const STATUS_LABELS: Record<Row['status'], string> = {
  draft: 'Draft',
  submitted: 'Submitted',
  in_assessment: 'In assessment',
  passed: 'Passed',
  declined: 'Declined',
  offered: 'Offered',
  onboarding: 'Onboarding',
  ready: 'Ready',
  staffed: 'Staffed',
  withdrawn: 'Withdrawn',
};
/** `unconfirmed` is an application in review. The list doesn't work out who acts next. */
const OWNERS: Record<Row['nextAction']['owner'], string> = {
  expert: 'Expert',
  ops: 'Ops',
  system: 'System',
  none: 'No action',
  unconfirmed: 'Open the review to check',
};

/** The viewer may no longer see private data, so none of it may stay on the page. */
export function isLostAccess<T extends { status?: number | undefined }>(
  problem: T | null,
): problem is T {
  return problem?.status !== undefined && [401, 403, 404, 410].includes(problem.status);
}
export const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

export function applicantFilters(search: string) {
  const fields = new URLSearchParams(search);
  const job = fields.get('jobId') ?? '';
  const status = (Object.keys(STATUS_LABELS) as Row['status'][]).find(
    (value) => value === fields.get('status'),
  );
  return { jobId: uuid.test(job) ? job : undefined, status };
}

export default function Page({ params }: PageProps) {
  const { rpc, queryClient } = usePrivateApi();
  // Set when a read shows that access was lost. Nothing reads again until Retry.
  const [lost, setLost] = useState<string | null>(null);
  const search = useLocation({ select: (location) => location.searchStr });
  const navigate = useNavigate();
  const filters = applicantFilters(search);
  const query = useInfiniteQuery({
    queryKey: ['applications', 'opsList', filters],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      rpc.applications.opsList.query({ ...filters, cursor: pageParam, limit: 25 }, { signal }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: lost === null,
    refetchOnWindowFocus: true,
  });
  const report = query.isError ? describeProblem(query.error) : null;
  const refused = isLostAccess(report) ? report.message : null;
  useEffect(() => {
    if (refused === null) return;
    setLost(refused);
    // Every list and review goes, not only what is on the screen.
    queryClient.removeQueries({ queryKey: ['applications'] });
  }, [refused, queryClient]);
  if (lost !== null || refused !== null) {
    return (
      <ErrorState
        title="Could not load applicants"
        message={lost ?? refused ?? ''}
        onRetry={() => setLost(null)}
      />
    );
  }
  const pages = query.data?.pages;
  const jobs = pages?.[0]?.jobs ?? [];
  const rows = pages?.flatMap(({ items }) => items) ?? [];
  const jobOptions = [
    { value: '', label: 'All jobs' },
    ...jobs.map(({ id, title }) => ({ value: id, label: title })),
  ];
  if (filters.jobId !== undefined && !jobOptions.some(({ value }) => value === filters.jobId)) {
    jobOptions.push({ value: filters.jobId, label: 'Selected job' });
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid max-w-2xl gap-3 sm:grid-cols-2">
        <Field label="Job">
          <Select
            value={filters.jobId ?? ''}
            options={jobOptions}
            onChange={(event) => {
              void navigate({
                to: '/applicants',
                search: { ...filters, jobId: event.target.value || undefined },
              });
            }}
          />
        </Field>
        <Field label="Status">
          <Select
            value={filters.status ?? ''}
            options={[
              { value: '', label: 'All statuses' },
              ...Object.entries(STATUS_LABELS).map(([value, label]) => ({ value, label })),
            ]}
            onChange={(event) => {
              void navigate({
                to: '/applicants',
                search: { ...filters, status: event.target.value || undefined },
              });
            }}
          />
        </Field>
      </div>
      {query.isPending && <p role="status">Loading applicants…</p>}
      {report && (
        <ErrorState
          message={report.message}
          onRetry={() => (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
        />
      )}
      {pages !== undefined && rows.length === 0 && (
        <EmptyState
          title={
            filters.jobId === undefined && filters.status === undefined
              ? 'No applications yet.'
              : 'No applications match these filters.'
          }
          {...(filters.jobId === undefined && filters.status === undefined
            ? {}
            : { description: 'Try another job or status.' })}
        />
      )}
      {rows.length > 0 && (
        <div className="relative min-w-0 overflow-x-auto rounded-xl border border-line">
          <table className="w-full min-w-[44rem] border-collapse text-left">
            <caption className="sr-only">Applicants</caption>
            <thead className="bg-subtle">
              <tr className="border-b border-line">
                {['Expert', 'Job', 'Status', 'Next to act', 'Status changed'].map((header) => (
                  <th
                    key={header}
                    scope="col"
                    className="px-cell-x py-cell-y text-label font-medium whitespace-nowrap text-ink-muted uppercase"
                  >
                    {header}
                  </th>
                ))}
                <th scope="col" className="px-cell-x py-cell-y">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.applicationId}
                  className="border-b border-line-soft transition-colors duration-150 last:border-b-0 hover:bg-subtle"
                >
                  <th
                    scope="row"
                    className="min-w-[9rem] px-cell-x py-cell-y font-medium wrap-break-word"
                  >
                    {row.expert?.name ?? <span className="text-ink-muted">Not shown</span>}
                  </th>
                  <td className="min-w-[12rem] px-cell-x py-cell-y wrap-break-word">
                    {row.job.title}
                  </td>
                  <td className="px-cell-x py-cell-y whitespace-nowrap">
                    {STATUS_LABELS[row.status]}
                  </td>
                  <td className="px-cell-x py-cell-y whitespace-nowrap">
                    {OWNERS[row.nextAction.owner]}
                  </td>
                  <td className="px-cell-x py-cell-y whitespace-nowrap text-ink-muted tabular-nums">
                    <time dateTime={String(row.statusChangedAt)}>
                      {new Date(row.statusChangedAt).toLocaleString()}
                    </time>
                  </td>
                  <td className="px-cell-x py-cell-y text-right whitespace-nowrap">
                    <Link
                      to="/applicants/$applicationId"
                      params={{ applicationId: row.applicationId }}
                      search={filters}
                      className="rounded-sm font-medium underline decoration-brand-grey underline-offset-4 hover:decoration-ink"
                    >
                      Review application
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {query.hasNextPage && (
        <Button
          className="self-start"
          disabled={query.isFetchingNextPage}
          onClick={() => query.fetchNextPage()}
        >
          Load more applicants
        </Button>
      )}
      <PageSlot name="applicants" params={params} />
    </div>
  );
}
