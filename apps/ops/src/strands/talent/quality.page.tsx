import {
  Badge,
  Card,
  Field,
  formatShowing,
  Input,
  Loading,
  LoadMoreBar,
  Select,
  TextLink,
  TextSkeleton,
  useDebouncedValue,
} from '@aptura/ui';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { PageProps } from '../../pages';
import { usePrivateApi } from '../../router';
import { BandWhisker, qualityLinks, TierBadge, type Tier } from './quality-support';
import { AccessBoundary, LoadProblem } from './talent-support';

/** The quality roster: every reviewed assignment, its tier, band and reasons. Ops only. */
export default function QualityPage(_props: PageProps) {
  return (
    <AccessBoundary subject="quality reviews">
      <Roster />
    </AccessBoundary>
  );
}

export function QualityNav({ current }: { current: string }) {
  return (
    <nav aria-label="Quality" className="flex flex-wrap gap-4">
      {qualityLinks.map(({ href, label }) =>
        href === current ? (
          <span key={href} aria-current="page" className="font-semibold">
            {label}
          </span>
        ) : (
          <TextLink key={href} href={href}>
            {label}
          </TextLink>
        ),
      )}
    </nav>
  );
}

function Roster() {
  const scope = usePrivateApi();
  const [projectId, setProjectId] = useState('');
  const [tier, setTier] = useState<Tier | ''>('');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText.trim());
  // 50 at a time, highest score first; filters and search run on the server.
  const roster = useInfiniteQuery({
    queryKey: ['quality', 'roster', projectId, tier, search],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      scope.rpc.quality.roster.query(
        {
          ...(projectId === '' ? {} : { projectId }),
          ...(tier === '' ? {} : { tier }),
          ...(search === '' ? {} : { search }),
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        { signal },
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    // Keep the filters and last rows on screen while a new filter loads.
    placeholderData: keepPreviousData,
    gcTime: 0,
  });
  const firstPage = roster.data?.pages[0];
  const rows = roster.data?.pages.flatMap((page) => page.rows) ?? [];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <QualityNav current="/quality" />
      <p className="text-ink-muted">
        Each assignment&apos;s review turns gold accuracy, reviewer scores, AI-assessed depth,
        reliability, responsiveness and throughput into a score with an 80% band. Small samples and
        late joiners are pulled toward the project average. Experts aren&apos;t shown tier names in
        the app, but tiers, scores and reasons are part of their record and are disclosed if they
        ask for their data.
      </p>
      {roster.isError && firstPage === undefined ? (
        <LoadProblem
          error={roster.error}
          subject="quality reviews"
          onRetry={() => roster.refetch()}
        />
      ) : firstPage === undefined ? (
        <Loading label="Loading reviews…">
          <TextSkeleton />
        </Loading>
      ) : (
        <>
          <div className="flex flex-wrap gap-2" aria-label="Tier counts">
            {firstPage.tiers.map((entry) => (
              <span key={entry.tier} className="inline-flex items-center gap-1">
                <TierBadge tier={entry} />
                <span className="tabular-nums">
                  {firstPage.counts?.[entry.tier] ?? '–'}
                  {firstPage.countsExact ? '' : '+'}
                </span>
              </span>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Search by expert">
              <Input
                type="search"
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
              />
            </Field>
            <Field label="Project">
              <Select
                options={[
                  { value: '', label: 'All projects' },
                  ...firstPage.projects.map(({ id, name }) => ({ value: id, label: name })),
                ]}
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
              />
            </Field>
            <Field label="Tier">
              <Select
                options={[
                  { value: '', label: 'All tiers' },
                  ...firstPage.tiers.map(({ tier: value, label }) => ({ value, label })),
                ]}
                value={tier}
                onChange={(event) => setTier(event.target.value as Tier | '')}
              />
            </Field>
          </div>
          {rows.length === 0 ? (
            <p className="text-ink-muted">No reviews match these filters.</p>
          ) : (
            <ul aria-label="Quality reviews" className="flex list-none flex-col gap-3 p-0">
              {rows.map((row) => (
                <li key={row.assignmentId}>
                  <Card className="flex min-w-0 flex-col gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <TextLink
                        className="min-w-0 font-semibold wrap-anywhere"
                        href={`/quality/reviews/${row.assignmentId}`}
                      >
                        {row.expertName}
                      </TextLink>
                      <TierBadge tier={row.tier} />
                      {row.overridden && <Badge>Set by a person</Badge>}
                      {row.joinedLate && <Badge tone="info">Late joiner</Badge>}
                    </div>
                    <p className="text-ink-muted wrap-anywhere">
                      {row.projectName} · {row.n} tasks · {row.activeDays} days on project
                    </p>
                    <BandWhisker
                      composite={row.composite}
                      bandLow={row.bandLow}
                      bandHigh={row.bandHigh}
                    />
                    {row.reasons.length > 0 && (
                      <ul aria-label="Reasons" className="flex list-none flex-wrap gap-2 p-0">
                        {row.reasons.map((reason) => (
                          <li key={reason.code}>
                            <Badge tone="neutral">{reason.code}</Badge>{' '}
                            <span className="text-sm text-ink-muted">{reason.label}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </Card>
                </li>
              ))}
            </ul>
          )}
          {rows.length > 0 && (
            <LoadMoreBar
              label="More quality reviews"
              summary={formatShowing(rows.length, firstPage.total)}
              hasMore={roster.hasNextPage}
              loading={roster.isFetchingNextPage}
              onLoadMore={() => void roster.fetchNextPage()}
            />
          )}
        </>
      )}
    </div>
  );
}
