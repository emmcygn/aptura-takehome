import {
  ActionRow,
  Badge,
  Button,
  ButtonLink,
  Card,
  DataTable,
  EmptyState,
  ErrorState,
  Field,
  Select,
  formatDate,
  formatDateTime,
  type BadgeTone,
  cursorTableProps,
  FilterChips,
  TableToolbar,
  useCursorQuery,
  useTableParams,
} from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import type { PageProps } from '../../pages';
import { AccessBoundary, watchAccess } from '../../access';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import type { ApiScope } from '../../trpc';
import { useUrlParams } from '../../url-params';
import { InvitePanel } from './invite-panel';
import { ProjectForm, type ProjectFormValues } from './project-form';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TONES: Record<string, BadgeTone> = {
  draft: 'neutral',
  active: 'success',
  paused: 'warning',
  completed: 'neutral',
  archived: 'neutral',
  published: 'success',
  closed: 'warning',
  pending: 'info',
  accepted: 'success',
  declined: 'neutral',
  expired: 'warning',
};
const STATUS_ACTIONS: Record<string, string> = {
  active: 'Make active',
  paused: 'Pause',
  completed: 'Mark completed',
  archived: 'Archive',
};

const MESSAGES: Record<string, string> = {
  invalid_input: 'Check the fields. Skills and fields must come from the list.',
  project_archived: 'An archived project cannot be edited.',
  status_not_allowed: 'The project cannot move to that status from here.',
  ops_inactive: 'Your account cannot change projects right now.',
};

function problemText(error: unknown): string {
  const problem = describeProblem(error);
  return (problem.reason !== undefined && MESSAGES[problem.reason]) || problem.message;
}

export default function Page({ params }: PageProps) {
  return (
    <AccessBoundary subject="this project">
      <ProjectPage params={params} />
    </AccessBoundary>
  );
}

function ProjectPage({ params }: Pick<PageProps, 'params'>) {
  const projectId = params.projectId ?? '';
  if (projectId === 'new') return <NewProject />;
  if (!UUID.test(projectId)) {
    return (
      <EmptyState
        title="This project does not exist."
        description="It may have been removed, or the link is wrong."
        action={<ButtonLink href="/projects">Back to projects</ButtonLink>}
      />
    );
  }
  return <ExistingProject projectId={projectId} params={params} />;
}

function useTerms() {
  const { query } = usePrivateApi();
  return useQuery(
    query(['projects', 'terms'], (rpc, signal) =>
      rpc.matching.listTerms.query(undefined, { signal }),
    ),
  );
}

function NewProject() {
  const { rpc, queryClient } = usePrivateApi();
  const navigate = useNavigate();
  const terms = useTerms();
  const [status, setStatus] = useState<'draft' | 'active'>('draft');
  if (terms.isPending) return <p role="status">Loading skills and fields…</p>;
  if (terms.isError) {
    return (
      <ErrorState message={describeProblem(terms.error).message} onRetry={() => terms.refetch()} />
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <p className="text-ink-muted">
        A draft project is private to ops. Make it active when you are ready to invite people.
      </p>
      <ProjectForm
        initial={null}
        skillOptions={terms.data.skills}
        domainOptions={terms.data.domains}
        submitLabel="Create project"
        extra={
          <Field label="Start as">
            <Select
              value={status}
              options={[
                { value: 'draft', label: 'Draft' },
                { value: 'active', label: 'Active' },
              ]}
              onChange={(e) => setStatus(e.target.value === 'active' ? 'active' : 'draft')}
            />
          </Field>
        }
        onSave={async (input) => {
          try {
            const created = await watchAccess(
              queryClient,
              rpc.projects.create.mutate({ input, status }),
            );
            await navigate({ to: `/projects/${created.projectId}` });
            return null;
          } catch (error) {
            return problemText(error);
          }
        }}
      />
    </div>
  );
}

const INVITES_REFRESH_MS = 15_000;
/** The server's page size for a project's invitations. */
const INVITES_PAGE = 50;

type Invitation = Awaited<
  ReturnType<ApiScope['rpc']['projects']['invitations']['query']>
>['items'][number];
const INVITE_STATUSES: readonly { value: Invitation['status']; label: string }[] = [
  { value: 'pending', label: 'Pending' },
  { value: 'accepted', label: 'Accepted' },
  { value: 'declined', label: 'Declined' },
  { value: 'expired', label: 'Expired' },
  { value: 'withdrawn', label: 'Withdrawn' },
];

function ExistingProject({
  projectId,
  params,
}: {
  projectId: string;
  params: PageProps['params'];
}) {
  const scope = usePrivateApi();
  const { rpc, query } = scope;
  const cache = useQueryClient();
  const terms = useTerms();
  const [editing, setEditing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const project = useQuery(
    query(['projects', 'opsGet', projectId], (api, signal) =>
      api.projects.opsGet.query({ projectId }, { signal }),
    ),
  );
  const inviteParams = useTableParams(useUrlParams(), { filters: ['status'], prefix: 'invites' });
  const inviteStatus = INVITE_STATUSES.find(
    ({ value }) => value === inviteParams.filters.status,
  )?.value;
  const invitations = useCursorQuery<Invitation>({
    key: ['projects', 'invitations', projectId, inviteParams.search ?? null, inviteStatus ?? null],
    owner: scope,
    getId: (row) => row.id,
    fetchPage: (cursor, signal) =>
      watchAccess(
        scope.queryClient,
        rpc.projects.invitations.query(
          { projectId, cursor, search: inviteParams.search, status: inviteStatus },
          { signal },
        ),
        signal,
      ),
  });
  // Experts answer in their own app, so check again now and then (swarm minor 1), and after
  // the invite panel sends (it invalidates this key). Only while one page is on screen, so a
  // refresh never takes away rows someone loaded.
  const onFirstPage = invitations.items.length <= INVITES_PAGE;
  const inviteVersion = useQuery({
    ...query(['projects', 'invitations', projectId, 'version'], (api, signal) =>
      api.projects.invitations.query({ projectId, limit: 1 }, { signal }),
    ),
    refetchInterval: onFirstPage ? INVITES_REFRESH_MS : false,
  });
  const seenVersion = useRef(0);
  useEffect(() => {
    const at = inviteVersion.dataUpdatedAt;
    if (at === 0) return;
    if (seenVersion.current !== 0 && at !== seenVersion.current) invitations.reload();
    seenVersion.current = at;
  }, [inviteVersion.dataUpdatedAt, invitations.reload]);
  const refresh = () => cache.invalidateQueries({ queryKey: ['projects'] });

  if (project.isPending) return <p role="status">Loading this project…</p>;
  if (project.isError) {
    return (
      <ErrorState
        title="Could not load this project"
        message={describeProblem(project.error).message}
        onRetry={() => project.refetch()}
      />
    );
  }
  const { project: saved, jobs, activeCount, nextStatuses } = project.data;
  const initial: ProjectFormValues = {
    name: saved.name,
    clientName: saved.clientName ?? '',
    description: saved.description,
    requiredSkills: saved.requiredSkills,
    requiredDomains: saved.requiredDomains,
    headcountTarget: saved.headcountTarget,
    targetPassRatePct: saved.targetPassRatePct,
    startsOn: saved.startsOn,
    endsOn: saved.endsOn,
  };

  async function move(status: (typeof nextStatuses)[number]) {
    setProblem(null);
    try {
      await watchAccess(cache, rpc.projects.setStatus.mutate({ projectId, status }));
      await refresh();
    } catch (error) {
      setProblem(problemText(error));
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <p className="text-[0.8125rem]">
        <a href="/projects">All projects</a>
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-heading text-[1.875rem] leading-tight wrap-anywhere">{saved.name}</h2>
        <Badge tone={TONES[saved.status] ?? 'neutral'}>{saved.status}</Badge>
      </div>
      {problem !== null && (
        <p role="alert" className="font-medium text-danger">
          {problem}
        </p>
      )}
      {editing ? (
        terms.data === undefined ? (
          <p role="status">Loading skills and fields…</p>
        ) : (
          <ProjectForm
            initial={initial}
            skillOptions={terms.data.skills}
            domainOptions={terms.data.domains}
            submitLabel="Save changes"
            onSave={async (input) => {
              try {
                await watchAccess(cache, rpc.projects.update.mutate({ projectId, input }));
                await refresh();
                setEditing(false);
                return null;
              } catch (error) {
                return problemText(error);
              }
            }}
          />
        )
      ) : (
        <Card>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-[minmax(9rem,auto)_1fr]">
            {[
              ['Client', saved.clientName ?? 'Not set'],
              ['Description', saved.description ?? 'None'],
              ['Skills', saved.requiredSkills.join(', ') || 'None'],
              ['Fields', saved.requiredDomains.join(', ') || 'None'],
              [
                'People needed',
                saved.headcountTarget === null
                  ? `${activeCount} staffed`
                  : `${activeCount} of ${saved.headcountTarget} staffed`,
              ],
              [
                'Target pass rate',
                saved.targetPassRatePct === null ? 'Not set' : `${saved.targetPassRatePct}%`,
              ],
              [
                'Dates',
                saved.startsOn === null
                  ? 'Not set'
                  : `${formatDate(saved.startsOn, { timeZone: 'UTC' })}${saved.endsOn === null ? '' : ` to ${formatDate(saved.endsOn, { timeZone: 'UTC' })}`}`,
              ],
            ].map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-[0.8125rem] text-ink-muted sm:pt-px">{label}</dt>
                <dd className="wrap-anywhere">{value}</dd>
              </div>
            ))}
          </dl>
          <ActionRow className="mt-4">
            {saved.status !== 'archived' && (
              <Button onClick={() => setEditing(true)}>Edit project</Button>
            )}
            {nextStatuses.map((status) => (
              <Button key={status} onClick={() => void move(status)}>
                {STATUS_ACTIONS[status] ?? status}
              </Button>
            ))}
            {saved.status === 'active' && (
              <ButtonLink href={`/projects/${projectId}/staffing`}>Staffing</ButtonLink>
            )}
            <ButtonLink href={`/projects/${projectId}/pipeline`}>Pipeline</ButtonLink>
          </ActionRow>
        </Card>
      )}

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-heading text-xl">Jobs</h2>
          {saved.status !== 'archived' && saved.status !== 'completed' && (
            <ButtonLink href={`/jobs/new?projectId=${projectId}`} variant="primary">
              Add a job
            </ButtonLink>
          )}
        </div>
        {jobs.length === 0 ? (
          <p className="mt-3 text-ink-muted">No jobs yet. Experts apply to jobs, so add one.</p>
        ) : (
          <ul className="mt-3 flex list-none flex-col gap-2 p-0">
            {jobs.map((job) => (
              <li key={job.id} className="flex flex-wrap items-center gap-2">
                <a href={`/jobs/${job.id}`}>{job.title}</a>
                <Badge tone={TONES[job.status] ?? 'neutral'}>{job.status}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {saved.status === 'active' ? (
        <InvitePanel
          projectId={projectId}
          skills={terms.data?.skills ?? saved.requiredSkills}
          role={{
            projectName: saved.name,
            roleTitle: (jobs.find((job) => job.status === 'published') ?? jobs[0])?.title,
            description: saved.description,
            domains: saved.requiredDomains,
            startsOn: saved.startsOn,
            endsOn: saved.endsOn,
          }}
          jobs={jobs}
        />
      ) : (
        <p className="text-ink-muted">Make the project active to invite experts.</p>
      )}

      <section aria-labelledby="invitations-heading" className="flex flex-col gap-3">
        <h2 id="invitations-heading" className="font-heading text-xl">
          Invitations
        </h2>
        <TableToolbar
          search={{
            label: 'Search invitations by name',
            value: inviteParams.searchText,
            onChange: inviteParams.setSearch,
          }}
          filters={
            <FilterChips
              label="Invitation status"
              options={INVITE_STATUSES}
              value={inviteStatus}
              onChange={(value) => inviteParams.setFilter('status', value)}
            />
          }
        />
        <DataTable
          label="Invitations"
          {...cursorTableProps(invitations, (error) => describeProblem(error).message)}
          empty={{
            title:
              inviteParams.search || inviteStatus
                ? 'No invitations match.'
                : 'Nobody has been invited yet.',
          }}
          getRowId={(row) => row.id}
          getRowLabel={(row) => row.expertName}
          columns={[
            { id: 'who', header: 'Expert', cell: (row) => row.expertName },
            {
              id: 'status',
              header: 'Status',
              cell: (row) => <Badge tone={TONES[row.status] ?? 'neutral'}>{row.status}</Badge>,
            },
            {
              id: 'kind',
              header: 'Sent as',
              cell: (row) => (row.kind === 'reactivation' ? 'Bring back' : 'Invite'),
            },
            { id: 'opened', header: 'Opened link', cell: (row) => (row.opened ? 'Yes' : 'No') },
            {
              id: 'sent',
              header: 'Sent',
              cell: (row) => formatDateTime(row.createdAt, { timeZone: 'UTC' }),
            },
          ]}
        />
      </section>
      <PageSlot name="projects" params={params} />
    </div>
  );
}
