import { ActionRow, Badge, ButtonLink, DataTable, formatDate, type BadgeTone } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { AccessBoundary } from '../../access';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';

const TONES: Record<string, BadgeTone> = {
  draft: 'neutral',
  active: 'success',
  paused: 'warning',
  completed: 'neutral',
  archived: 'neutral',
};
const LABELS: Record<string, string> = {
  draft: 'Draft',
  active: 'Active',
  paused: 'Paused',
  completed: 'Completed',
  archived: 'Archived',
};

function ProjectTable() {
  const { query } = usePrivateApi();
  const projects = useQuery(
    query(['projects', 'opsList'], (rpc, signal) =>
      rpc.projects.opsList.query(undefined, { signal }),
    ),
  );
  const rows = projects.data?.projects ?? [];
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-ink-muted">Create a project, add jobs to it, then invite experts.</p>
        <ActionRow>
          <ButtonLink href="/projects/new" variant="primary">
            New project
          </ButtonLink>
          <ButtonLink href="/bring-back">Bring back past experts</ButtonLink>
        </ActionRow>
      </div>
      <DataTable
        label="Projects"
        rows={rows}
        status={projects.isError ? 'error' : projects.isPending ? 'loading' : 'ready'}
        error={{
          message: describeProblem(projects.error).message,
          onRetry: () => projects.refetch(),
        }}
        empty={{
          title: 'There are no projects yet.',
          description: 'Create a project to start staffing it.',
          action: (
            <ButtonLink href="/projects/new" variant="primary">
              New project
            </ButtonLink>
          ),
        }}
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.name}
        getRowHref={(row) => `/projects/${row.id}/pipeline`}
        columns={[
          { id: 'name', header: 'Project', cell: (row) => row.name },
          { id: 'client', header: 'Client', cell: (row) => row.clientName ?? 'Not set' },
          {
            id: 'status',
            header: 'Status',
            cell: (row) => (
              <Badge tone={TONES[row.status] ?? 'neutral'}>
                {LABELS[row.status] ?? row.status}
              </Badge>
            ),
          },
          {
            id: 'dates',
            header: 'Dates',
            cell: (row) =>
              row.startsOn === null
                ? 'Not set'
                : `${formatDate(row.startsOn, { timeZone: 'UTC' })}${
                    row.endsOn === null ? '' : ` to ${formatDate(row.endsOn, { timeZone: 'UTC' })}`
                  }`,
          },
          { id: 'jobs', header: 'Jobs', align: 'right', cell: (row) => row.jobCount },
          {
            id: 'staffed',
            header: 'Staffed',
            align: 'right',
            cell: (row) =>
              `${row.activeCount}${row.headcountTarget === null ? '' : ` / ${row.headcountTarget}`}`,
          },
          {
            id: 'invites',
            header: 'Open invites',
            align: 'right',
            cell: (row) => row.pendingInvites,
          },
        ]}
      />
    </div>
  );
}

/** The project list and New project come from here. The ranking links come from the slot. */
export default function Page({ params }: PageProps) {
  return (
    // One boundary for the page: losing access clears the table and the ranking links together.
    <AccessBoundary subject="these projects">
      <div className="flex min-w-0 flex-col gap-8">
        <ProjectTable />
        <PageSlot name="projects" params={params} />
      </div>
    </AccessBoundary>
  );
}
