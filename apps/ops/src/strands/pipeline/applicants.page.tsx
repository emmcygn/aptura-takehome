import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Select,
  applicationStatusMeta,
  formatShowing,
  useDebouncedValue,
  type BadgeTone,
} from '@aptura/ui';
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

/** Who acts next, coloured so ops can scan for their own work. */
const OWNER_TONES: Record<Row['nextAction']['owner'], BadgeTone> = {
  ops: 'warning',
  unconfirmed: 'warning',
  expert: 'info',
  system: 'neutral',
  none: 'neutral',
};

type SortKey = 'expert' | 'job' | 'status' | 'owner' | 'changed';
export type ApplicantSort = { key: SortKey; direction: 'asc' | 'desc' };
const COLUMNS: { key: SortKey; label: string }[] = [
  { key: 'expert', label: 'Expert' },
  { key: 'job', label: 'Job' },
  { key: 'status', label: 'Status' },
  { key: 'owner', label: 'Next to act' },
  { key: 'changed', label: 'Status changed' },
];
const STATUS_ORDER = Object.keys(STATUS_LABELS);

function sortValue(row: Row, key: SortKey): string | number {
  switch (key) {
    case 'expert':
      return (row.expert?.name ?? '').toLowerCase();
    case 'job':
      return row.job.title.toLowerCase();
    case 'status':
      return STATUS_ORDER.indexOf(row.status);
    case 'owner':
      return OWNERS[row.nextAction.owner].toLowerCase();
    case 'changed':
      return new Date(row.statusChangedAt).getTime();
  }
}

/**
 * Narrows and orders the rows already loaded. The server pages by newest status change, so
 * "Load more" adds rows and they are sorted again with the rest.
 */
export function viewRows(
  rows: readonly Row[],
  { text, owner, sort }: { text: string; owner: string; sort: ApplicantSort },
): Row[] {
  const needle = text.trim().toLowerCase();
  const kept = rows.filter(
    (row) =>
      (owner === '' || row.nextAction.owner === owner) &&
      (needle === '' ||
        (row.expert?.name ?? '').toLowerCase().includes(needle) ||
        row.job.title.toLowerCase().includes(needle)),
  );
  const sign = sort.direction === 'asc' ? 1 : -1;
  return kept.sort((a, b) => {
    const left = sortValue(a, sort.key);
    const right = sortValue(b, sort.key);
    if (left < right) return -sign;
    if (left > right) return sign;
    return a.applicationId.localeCompare(b.applicationId);
  });
}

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
  const text = (fields.get('search') ?? '').trim().slice(0, 100);
  return {
    jobId: uuid.test(job) ? job : undefined,
    status,
    search: text === '' ? undefined : text,
  };
}

export default function Page({ params }: PageProps) {
  const { rpc, queryClient } = usePrivateApi();
  // Set when a read shows that access was lost. Nothing reads again until Retry.
  const [lost, setLost] = useState<string | null>(null);
  const search = useLocation({ select: (location) => location.searchStr });
  const navigate = useNavigate();
  const filters = applicantFilters(search);
  const [text, setText] = useState(filters.search ?? '');
  // The server searches every application, 300 ms after typing stops; the URL keeps it.
  const settled = useDebouncedValue(text.trim());
  useEffect(() => {
    if ((settled || undefined) === filters.search) return;
    void navigate({
      to: '/applicants',
      search: { ...filters, search: settled || undefined },
      replace: true,
    });
  }, [settled, filters, navigate]);
  const [owner, setOwner] = useState('');
  const [sort, setSort] = useState<ApplicantSort>({ key: 'changed', direction: 'desc' });
  const query = useInfiniteQuery({
    queryKey: ['applications', 'opsList', filters],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      rpc.applications.opsList.query({ ...filters, cursor: pageParam, limit: 50 }, { signal }),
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
        title="Could not load experts in review"
        message={lost ?? refused ?? ''}
        onRetry={() => setLost(null)}
      />
    );
  }
  const pages = query.data?.pages;
  const jobs = pages?.[0]?.jobs ?? [];
  const loaded = pages?.flatMap(({ items }) => items) ?? [];
  const rows = viewRows(loaded, { text: filters.search ?? '', owner, sort });
  const total = pages?.[0]?.total ?? null;
  const jobOptions = [
    { value: '', label: 'All jobs' },
    ...jobs.map(({ id, title }) => ({ value: id, label: title })),
  ];
  if (filters.jobId !== undefined && !jobOptions.some(({ value }) => value === filters.jobId)) {
    jobOptions.push({ value: filters.jobId, label: 'Selected job' });
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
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
        <Field label="Next to act">
          <Select
            value={owner}
            options={[
              { value: '', label: 'Anyone' },
              ...Object.entries(OWNERS).map(([value, label]) => ({ value, label })),
            ]}
            onChange={(event) => setOwner(event.target.value)}
          />
        </Field>
        <Field label="Find expert or job">
          <Input
            type="search"
            value={text}
            placeholder="Name or job title"
            onChange={(event) => setText(event.target.value)}
          />
        </Field>
      </div>
      {query.isPending && <p role="status">Loading experts in review…</p>}
      {report && (
        <ErrorState
          message={report.message}
          onRetry={() => (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
        />
      )}
      {pages !== undefined && loaded.length > 0 && rows.length === 0 && (
        <EmptyState
          title="No loaded applications match."
          description="Clear the search or the Next to act filter."
        />
      )}
      {pages !== undefined && loaded.length === 0 && (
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
            <caption className="sr-only">Experts in review</caption>
            <thead className="bg-subtle">
              <tr className="border-b border-line">
                {COLUMNS.map(({ key, label }) => {
                  const active = sort.key === key;
                  return (
                    <th
                      key={key}
                      scope="col"
                      aria-sort={
                        active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined
                      }
                      className="px-cell-x py-cell-y text-label font-medium whitespace-nowrap text-ink-muted uppercase"
                    >
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-sm uppercase hover:text-ink"
                        onClick={() =>
                          setSort({
                            key,
                            direction:
                              active && sort.direction === 'asc'
                                ? 'desc'
                                : active
                                  ? 'asc'
                                  : key === 'changed'
                                    ? 'desc'
                                    : 'asc',
                          })
                        }
                      >
                        {label}
                        <span aria-hidden="true" className={active ? 'text-ink' : 'opacity-40'}>
                          {active ? (sort.direction === 'asc' ? '▲' : '▼') : '↕'}
                        </span>
                      </button>
                    </th>
                  );
                })}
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
                    <Badge tone={applicationStatusMeta(row.status, 'ops').tone}>
                      {STATUS_LABELS[row.status]}
                    </Badge>
                  </td>
                  <td className="px-cell-x py-cell-y whitespace-nowrap">
                    <Badge tone={OWNER_TONES[row.nextAction.owner]}>
                      {OWNERS[row.nextAction.owner]}
                    </Badge>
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
      {pages !== undefined && loaded.length > 0 && (
        <p aria-live="polite" className="text-sm text-ink-muted tabular-nums">
          {formatShowing(loaded.length, total)}
          {owner !== '' && ` (${rows.length} with this Next to act)`}
        </p>
      )}
      {query.hasNextPage && (
        <Button
          className="self-start"
          disabled={query.isFetchingNextPage}
          onClick={() => query.fetchNextPage()}
        >
          Load more experts
        </Button>
      )}
      <PageSlot name="applicants" params={params} />
    </div>
  );
}
