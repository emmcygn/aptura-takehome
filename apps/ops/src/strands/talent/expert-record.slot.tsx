import { Card, TextLink } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { usePrivateApi } from '../../router';
import { BandWhisker, TierBadge } from './quality-support';
import { AccessBoundary, isUuid, LoadProblem } from './talent-support';

/** Quality reviews on Pipeline's expert record. Ops only. */
export default function ExpertQualitySlot({ params }: PageProps) {
  const { expertId } = params;
  if (!isUuid(expertId)) return null;
  return (
    <AccessBoundary subject="quality reviews">
      <ExpertQuality expertId={expertId} />
    </AccessBoundary>
  );
}

function ExpertQuality({ expertId }: { expertId: string }) {
  const scope = usePrivateApi();
  const quality = useQuery({
    ...scope.query(['quality', 'expert', expertId], (rpc, signal) =>
      rpc.quality.expert.query({ expertId }, { signal }),
    ),
    gcTime: 0,
  });
  if (quality.isPending) return null;
  if (quality.isError) {
    return (
      <LoadProblem
        error={quality.error}
        subject="quality reviews"
        onRetry={() => quality.refetch()}
      />
    );
  }
  const [newest, ...older] = quality.data.reviews;
  return (
    <Card className="flex min-w-0 flex-col gap-2">
      <h2 className="font-heading text-xl">Quality and re-staffing</h2>
      {newest === undefined ? (
        <p className="text-ink-muted">No quality reviews yet.</p>
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <TierBadge tier={newest.tier} />
            <span className="wrap-anywhere">{newest.summary}</span>
          </div>
          <BandWhisker
            composite={newest.composite}
            bandLow={newest.bandLow}
            bandHigh={newest.bandHigh}
          />
          {newest.reasons.length > 0 && (
            <p className="text-ink-muted">{newest.reasons.map(({ label }) => label).join(' · ')}</p>
          )}
          <p>
            <TextLink href={`/quality/reviews/${newest.assignmentId}`}>Open the review</TextLink>
          </p>
          {older.length > 0 && (
            <p className="text-ink-muted">
              Earlier:{' '}
              {older.map((review) => `${review.projectName} (${review.tier.label})`).join(', ')}
            </p>
          )}
        </>
      )}
      <p className="text-ink-muted">
        Ops only in the app. Tiers and review notes are part of the expert&apos;s record and are
        disclosed if they ask for their data.
      </p>
    </Card>
  );
}
