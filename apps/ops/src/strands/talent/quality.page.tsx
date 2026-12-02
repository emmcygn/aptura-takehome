import { Badge, Card, Field, Loading, Select, TextLink, TextSkeleton } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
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
  const roster = useQuery({
    ...scope.query(['quality', 'roster', projectId, tier], (rpc, signal) =>
      rpc.quality.roster.query(
        {
          ...(projectId === '' ? {} : { projectId }),
          ...(tier === '' ? {} : { tier }),
        },
        { signal },
      ),
    ),
    gcTime: 0,
  });

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <QualityNav current="/quality" />
      <p className="text-ink-muted">
        Each assignment&apos;s review turns gold accuracy, reviewer scores, AI-assessed depth,
        reliability, responsiveness and throughput into a score with an 80% band. Small samples and
        late joiners are pulled toward the project average. Experts never see this page.
      </p>
      {roster.isPending ? (
        <Loading label="Loading reviews…">
          <TextSkeleton />
        </Loading>
      ) : roster.isError ? (
        <LoadProblem
          error={roster.error}
          subject="quality reviews"
          onRetry={() => roster.refetch()}
        />
      ) : (
        <>
          <div className="flex flex-wrap gap-2" aria-label="Tier counts">
            {roster.data.tiers.map((entry) => (
              <span key={entry.tier} className="inline-flex items-center gap-1">
                <TierBadge tier={entry} />
                <span className="tabular-nums">{roster.data.counts[entry.tier]}</span>
              </span>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Project">
              <Select
                options={[
                  { value: '', label: 'All projects' },
                  ...roster.data.projects.map(({ id, name }) => ({ value: id, label: name })),
                ]}
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
              />
            </Field>
            <Field label="Tier">
              <Select
                options={[
                  { value: '', label: 'All tiers' },
                  ...roster.data.tiers.map(({ tier: value, label }) => ({ value, label })),
                ]}
                value={tier}
                onChange={(event) => setTier(event.target.value as Tier | '')}
              />
            </Field>
          </div>
          {roster.data.rows.length === 0 ? (
            <p className="text-ink-muted">No reviews match these filters.</p>
          ) : (
            <ul aria-label="Quality reviews" className="flex list-none flex-col gap-3 p-0">
              {roster.data.rows.map((row) => (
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
                            <Badge tone="neutral">
                              <span title={reason.label}>{reason.code}</span>
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    )}
                  </Card>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
