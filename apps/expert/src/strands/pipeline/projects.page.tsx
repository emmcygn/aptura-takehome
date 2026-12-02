import {
  Button,
  Card,
  CardSkeleton,
  EmptyState,
  ErrorState,
  formatDate,
  formatDateTime,
  formatPay,
  Loading,
} from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import type { PageProps } from '../../pages';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import { isGone, problemText } from './application-text';
import { readMyAssignments, type Cursor, type Terms } from './my-assignments-api';
import { InvitationsSection } from './invitations-section';
import { useRefreshOnFocus } from './use-refresh';

const assignmentsKey = ['pipeline', 'my-assignments'] as const;

function TermsList({ terms }: { terms: Terms | null }) {
  if (terms === null) return <p>The terms for this project were not saved.</p>;
  const rows = [
    ['Pay', `${formatPay(terms)} (${terms.currency})`],
    ['Estimated hours per week', terms.hoursPerWeek ?? 'Not specified'],
    [
      'Start date',
      terms.startsOn === null ? 'Not specified' : formatDate(terms.startsOn, { timeZone: 'UTC' }),
    ],
  ] as const;
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-[minmax(9rem,auto)_1fr]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-[0.8125rem] text-ink-muted sm:pt-px">{label}</dt>
          <dd className="wrap-anywhere">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** One page of projects, followed by the next page once it is asked for. */
function AssignmentsPage({ cursor, onGone }: { cursor: Cursor | null; onGone: () => void }) {
  const { query } = usePrivateApi();
  const [showNext, setShowNext] = useState(false);
  const page = useQuery(
    query([...assignmentsKey, cursor], (rpc, signal) => readMyAssignments(rpc, cursor, signal)),
  );
  const gone = page.isError && isGone(page.error);
  useEffect(() => {
    if (gone) onGone();
  }, [gone, onGone]);
  useRefreshOnFocus(() => void page.refetch());
  if (gone) return null; // The whole list is about to be cleared.
  if (page.data === undefined) {
    return page.isError ? (
      <ErrorState
        title="Could not load your projects"
        message={problemText(page.error)}
        onRetry={() => page.refetch()}
      />
    ) : (
      <Loading label="Loading your projects…">
        <CardSkeleton />
      </Loading>
    );
  }
  const { items, nextCursor } = page.data;
  return (
    <>
      {page.isError && <p role="alert">We could not check for changes. This may be out of date.</p>}
      {items.length === 0 && cursor === null && (
        <EmptyState
          title="Projects you join will appear here."
          description="When the team assigns you to a project, you can see it here."
          titleAs="p"
        />
      )}
      <ul role="list" className="flex min-w-0 flex-col gap-4">
        {items.map(({ assignmentId, projectName, jobTitle, assignedAt, terms }) => (
          <li key={assignmentId}>
            <Card title={<span className="wrap-anywhere">{projectName}</span>}>
              <div className="flex min-w-0 flex-col gap-3">
                <p className="wrap-anywhere">{jobTitle ?? 'The job title is not available.'}</p>
                <p>
                  {assignedAt === null
                    ? 'The date you were assigned is not available.'
                    : `Assigned ${formatDateTime(assignedAt, { timeZone: 'UTC' })}`}
                </p>
                <TermsList terms={terms} />
              </div>
            </Card>
          </li>
        ))}
      </ul>
      {nextCursor !== null &&
        (showNext ? (
          <AssignmentsPage cursor={nextCursor} onGone={onGone} />
        ) : (
          <Button className="self-start" onClick={() => setShowNext(true)}>
            Show more projects
          </Button>
        ))}
    </>
  );
}

export default function Page({ params }: PageProps) {
  const cache = useQueryClient();
  const [revoked, setRevoked] = useState(false);
  // Removing the queries also stops any late reply from bringing the data back.
  const onGone = useCallback(() => {
    cache.removeQueries({ queryKey: assignmentsKey });
    setRevoked(true);
  }, [cache]);
  return (
    <>
      <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
        <InvitationsSection />
        {revoked ? (
          <ErrorState
            title="Could not load your projects"
            message="You can no longer see these projects."
            onRetry={() => setRevoked(false)}
          />
        ) : (
          <AssignmentsPage cursor={null} onGone={onGone} />
        )}
      </div>
      <PageSlot name="projects" params={params} />
    </>
  );
}
