import { Badge, Loading, TextLink, TextSkeleton } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { usePrivateApi } from '../../router';
import { AccessBoundary, isUuid, LoadProblem, staffingPath } from './talent-support';

/**
 * On a page about one project, this links to its ranking. The main Projects
 * page has no project ID, so there it lists every open project. Otherwise, ops
 * couldn't reach a ranking from the menu.
 */
export default function ProjectsSlot({ params }: PageProps) {
  const { projectId } = params;
  if (projectId === undefined) {
    return (
      <AccessBoundary subject="these projects">
        <ProjectList />
      </AccessBoundary>
    );
  }
  if (!isUuid(projectId)) return null;
  return (
    <p>
      <TextLink href={`/matching/${projectId}`}>See ranked experts for this project</TextLink>
    </p>
  );
}

function ProjectList() {
  const scope = usePrivateApi();
  const list = useQuery({
    ...scope.query(['talent', 'projects'], (rpc, signal) =>
      rpc.matching.listProjects.query(undefined, { signal }),
    ),
    gcTime: 0,
  });
  return (
    <section aria-labelledby="project-rankings" className="flex min-w-0 flex-col gap-3">
      <h2
        id="project-rankings"
        className="font-heading text-[1.5rem] leading-tight tracking-[-0.01em]"
      >
        Ranked experts by project
      </h2>
      {list.isPending ? (
        <Loading label="Loading projects…">
          <TextSkeleton />
        </Loading>
      ) : list.isError ? (
        <LoadProblem error={list.error} subject="these projects" onRetry={() => list.refetch()} />
      ) : list.data.projects.length === 0 ? (
        <p className="text-ink-muted">There are no open projects to rank experts for.</p>
      ) : (
        <>
          <ul className="flex list-none flex-col gap-2 p-0">
            {list.data.projects.map(({ id, name, status }) => (
              <li key={id} className="flex min-w-0 flex-wrap items-center gap-2">
                <TextLink className="min-w-0 wrap-anywhere" href={`/matching/${id}`}>
                  {name}
                </TextLink>
                <Badge tone={status === 'active' ? 'success' : 'neutral'}>
                  {status === 'active' ? 'Active' : 'Draft'}
                </Badge>
                {status === 'active' && (
                  <TextLink href={staffingPath(id)} aria-label={`Staffing for ${name}`}>
                    Staffing
                  </TextLink>
                )}
              </li>
            ))}
          </ul>
          {list.data.more && (
            <p className="text-ink-muted">Only the 50 newest open projects are shown.</p>
          )}
        </>
      )}
    </section>
  );
}
