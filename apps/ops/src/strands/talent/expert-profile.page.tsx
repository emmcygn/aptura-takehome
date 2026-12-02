import { Card, CardSkeleton, EmptyState, Loading } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { usePrivateApi } from '../../router';
import { AccessBoundary, isUuid, LoadProblem } from './talent-support';

export default function ExpertProfile({ params }: PageProps) {
  const { expertId } = params;
  if (!isUuid(expertId)) {
    return (
      <EmptyState
        title="We couldn't find this expert"
        description="Open an expert from the experts list."
      />
    );
  }
  // A new expert starts clean, so nothing from the last one can show.
  return (
    <AccessBoundary key={expertId} subject="this expert">
      <Profile expertId={expertId} />
    </AccessBoundary>
  );
}

const SECTIONS = [
  { field: 'skills', title: 'Skills' },
  { field: 'domains', title: 'Fields' },
] as const;

function Profile({ expertId }: { expertId: string }) {
  const scope = usePrivateApi();
  const profile = useQuery({
    ...scope.query(['talent', 'ops-profile', expertId], (rpc, signal) =>
      rpc.profiles.getForOps.query({ expertId }, { signal }),
    ),
    // Always ask for what's shared now, and don't keep anyone's profile after leaving the page.
    staleTime: 0,
    gcTime: 0,
  });

  if (profile.isPending) {
    return (
      <Loading label="Loading this expert's profile…">
        <CardSkeleton />
      </Loading>
    );
  }
  // Don't keep showing old details if a refresh fails. They might not be shared any more.
  if (profile.isError || !profile.data) {
    return (
      <LoadProblem error={profile.error} subject="this expert" onRetry={() => profile.refetch()} />
    );
  }
  const { expert, profile: shared } = profile.data;
  if (expert.erased) {
    return (
      <EmptyState
        title="This expert's details have been erased"
        description="Their profile is no longer available. There is nothing for ops to do."
      />
    );
  }
  return (
    <Card>
      <div className="flex min-w-0 flex-col gap-stack">
        <div>
          <h2 className="font-heading text-[1.5rem] leading-tight tracking-[-0.01em] wrap-anywhere">
            {expert.name}
          </h2>
          <p className="text-ink-muted">
            These are the skills and fields this expert chose to share. Some may have been suggested
            from their CV, but only ones they accepted are here. Aptura hasn't checked them.
          </p>
        </div>
        {SECTIONS.map(({ field, title }) => (
          <section key={field} aria-labelledby={`shared-${field}`}>
            <h3 id={`shared-${field}`} className="font-semibold">
              {title}
            </h3>
            {shared.values[field].length === 0 ? (
              <p className="text-ink-muted">
                Skills and fields appear here once the expert confirms or adds them.
              </p>
            ) : (
              <ul className="mt-1 flex list-none flex-col gap-2 p-0">
                {shared.values[field].map(({ value }) => (
                  <li key={value}>
                    <p className="font-medium wrap-anywhere">{value}</p>
                    <p className="text-sm text-ink-muted">
                      Added by the expert, not checked by Aptura
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>
    </Card>
  );
}
