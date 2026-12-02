import {
  Button,
  Card,
  Field,
  formatDate,
  Loading,
  Select,
  TextLink,
  TextSkeleton,
  useToast,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { QualityNav } from './quality.page';
import { TierBadge } from './quality-support';
import { AccessBoundary, LoadProblem } from './talent-support';

/**
 * "Experts to re-staff for <project>": people whose newest review is
 * Re-staff priority or Eligible, best first, with one invite button each.
 * The full invite with pay and acceptance belongs to the projects work (W5).
 */
export default function QualityRestaffPage(_props: PageProps) {
  return (
    <AccessBoundary subject="re-staffing">
      <Restaff />
    </AccessBoundary>
  );
}

function Restaff() {
  const scope = usePrivateApi();
  const [projectId, setProjectId] = useState('');
  const targets = useQuery({
    ...scope.query(['quality', 'targets'], (rpc, signal) =>
      rpc.quality.targetProjects.query(undefined, { signal }),
    ),
    gcTime: 0,
  });
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <QualityNav current="/quality/restaff" />
      {targets.isPending ? (
        <Loading label="Loading projects…">
          <TextSkeleton />
        </Loading>
      ) : targets.isError ? (
        <LoadProblem error={targets.error} subject="projects" onRetry={() => targets.refetch()} />
      ) : (
        <Field label="Project to staff">
          <Select
            placeholder="Choose a project"
            options={targets.data.projects.map(({ id, name }) => ({ value: id, label: name }))}
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
          />
        </Field>
      )}
      {projectId !== '' && <RestaffList key={projectId} projectId={projectId} />}
    </div>
  );
}

function RestaffList({ projectId }: { projectId: string }) {
  const scope = usePrivateApi();
  const toast = useToast();
  const list = useQuery({
    ...scope.query(['quality', 'restaff', projectId], (rpc, signal) =>
      rpc.quality.restaff.query({ projectId }, { signal }),
    ),
    gcTime: 0,
  });
  if (list.isPending) {
    return (
      <Loading label="Loading experts…">
        <TextSkeleton />
      </Loading>
    );
  }
  if (list.isError) {
    return <LoadProblem error={list.error} subject="experts" onRetry={() => list.refetch()} />;
  }
  const { project, rows, excluded, waiting } = list.data;

  async function invite(expertId: string, name: string) {
    try {
      const result = await scope.rpc.quality.invite.mutate({ projectId, expertId });
      toast(
        result.alreadyContactedAt !== null
          ? { tone: 'info', title: `${name}: ${contactedText(result.alreadyContactedAt)}` }
          : {
              tone: 'success',
              title: result.alreadyInvited
                ? `${name} was already invited`
                : `Invite sent to ${name}`,
            },
      );
      await list.refetch();
    } catch (error) {
      toast({ tone: 'danger', title: describeProblem(error).message });
    }
  }

  return (
    <section aria-labelledby="restaff-heading" className="flex min-w-0 flex-col gap-3">
      <h2 id="restaff-heading" className="font-heading text-xl wrap-anywhere">
        Experts to re-staff for {project.name}
      </h2>
      <p className="text-ink-muted">
        {excluded} not shown: do not re-staff. {waiting} waiting for a review or more work first.
      </p>
      {rows.length === 0 ? (
        <p className="text-ink-muted">Nobody from past projects is ready to re-staff yet.</p>
      ) : (
        <ol aria-label="Experts to re-staff" className="flex list-none flex-col gap-3 p-0">
          {rows.map((row) => (
            <li key={row.expertId}>
              <Card className="flex min-w-0 flex-col gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <TextLink
                    className="min-w-0 font-semibold wrap-anywhere"
                    href={`/experts/${row.expertId}`}
                  >
                    {row.expertName}
                  </TextLink>
                  <TierBadge tier={row.tier} />
                </div>
                <p className="wrap-anywhere">{row.reason}</p>
                <p>
                  <TextLink href={`/quality/reviews/${row.fromAssignmentId}`}>
                    See the review
                  </TextLink>
                </p>
                <div>
                  {row.invited ? (
                    <span className="font-medium">Invited</span>
                  ) : row.contactedAt !== null ? (
                    <span className="font-medium">{contactedText(row.contactedAt)}</span>
                  ) : (
                    <Button
                      variant="primary"
                      loadingLabel="Inviting…"
                      onClick={() => invite(row.expertId, row.expertName)}
                    >
                      Invite to {project.name}
                    </Button>
                  )}
                </div>
              </Card>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** Bring back or this list already emailed them about this project in the last 7 days. */
function contactedText(at: Date | string) {
  return `Already contacted on ${formatDate(at, { timeZone: 'UTC' })}`;
}
