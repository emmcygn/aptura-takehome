import {
  ActionRow,
  Button,
  Card,
  Checkbox,
  cursorTableProps,
  DataTable,
  EmptyState,
  ErrorState,
  Field,
  Input,
  FilterChips,
  Select,
  TableToolbar,
  useCursorQuery,
  useTableParams,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { ProviderNotice } from '../../provider-modes';
import { usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';
import { useUrlParams } from '../../url-params';
import { ENROLL_OUTCOMES, SequencesGate, STOP_LABELS } from './sequences-ui';
import { at, UUID } from './sourcing-ui';

export default function SequencePage({ params }: PageProps) {
  const sequenceId = params.sequenceId ?? '';
  if (!UUID.test(sequenceId)) return <EmptyState title="Sequence not found." />;
  return (
    <SequencesGate>
      <Sequence sequenceId={sequenceId} />
    </SequencesGate>
  );
}

const STATUSES = ['new', 'contacted', 'replied', 'converted', 'do_not_contact'] as const;

type SequenceEnrollment = Awaited<
  ReturnType<ApiScope['rpc']['sequences']['enrollments']['query']>
>['items'][number];
const ENROLMENT_STATES: readonly { value: SequenceEnrollment['state']; label: string }[] = [
  { value: 'active', label: 'Active' },
  { value: 'sending', label: 'Sending' },
  { value: 'completed', label: 'Finished' },
  { value: 'stopped', label: 'Stopped' },
];

function Sequence({ sequenceId }: { sequenceId: string }) {
  const scope = usePrivateApi();
  const view = useQuery(
    scope.query(['sourcing', 'sequence', sequenceId], (rpc, signal) =>
      rpc.sequences.get.query({ sequenceId }, { signal }),
    ),
  );
  const peopleParams = useTableParams(useUrlParams(), { filters: ['state'], prefix: 'people' });
  const peopleState = ENROLMENT_STATES.find(
    ({ value }) => value === peopleParams.filters.state,
  )?.value;
  const people = useCursorQuery<SequenceEnrollment>({
    key: [
      'sourcing',
      'sequence-people',
      sequenceId,
      peopleParams.search ?? null,
      peopleState ?? null,
    ],
    owner: scope,
    getId: (row) => row.id,
    fetchPage: (cursor, signal) =>
      scope.rpc.sequences.enrollments.query(
        { sequenceId, cursor, search: peopleParams.search, state: peopleState },
        { signal },
      ),
  });
  const filters = useQuery(
    scope.query(['sourcing', 'sequence-filters'], (rpc, signal) =>
      rpc.sequences.filters.query(undefined, { signal }),
    ),
  );
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [applied, setApplied] = useState({ search: '', status: '' });
  const candidates = useQuery(
    scope.query(
      ['sourcing', 'sequence-candidates', applied.search, applied.status],
      (rpc, signal) =>
        rpc.outreach.prospects.query(
          {
            limit: 100,
            ...(applied.search ? { search: applied.search } : {}),
            ...(applied.status ? { status: applied.status as (typeof STATUSES)[number] } : {}),
          },
          { signal },
        ),
    ),
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [filterId, setFilterId] = useState('');
  const [filterName, setFilterName] = useState('');
  const [results, setResults] = useState<{ name: string; outcome: string }[]>([]);
  const [message, setMessage] = useState<string | null>(null);

  if (view.data === undefined) {
    return view.isError ? (
      <ErrorState message={describeProblem(view.error).message} onRetry={() => view.refetch()} />
    ) : (
      <p role="status">Loading sequence…</p>
    );
  }
  const data = view.data;
  const names = new Map((candidates.data?.items ?? []).map((row) => [row.id, row.name]));

  async function act(work: () => Promise<string | null>) {
    setMessage(null);
    try {
      const text = await work();
      if (text !== null) setMessage(text);
      people.reload();
      await view.refetch();
    } catch (error) {
      setMessage(describeProblem(error).message);
    }
  }

  const enroll = (input: { prospectIds?: string[]; filterId?: string }) =>
    act(async () => {
      const response = await scope.rpc.sequences.enroll.mutate({ sequenceId, ...input });
      setResults(
        response.results.map(({ prospectId, outcome }) => ({
          name: names.get(prospectId) ?? prospectId,
          outcome,
        })),
      );
      setSelected([]);
      return null;
    });

  const { funnel } = data;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ProviderNotice kind="sequences" lead="Practice provider: sequence sends are a stand-in.">
        Steps run on the demo clock, and every email lands in the redirect inbox, not with a real
        prospect. In production, sends go out on our own domain with suppressions and send caps.
      </ProviderNotice>
      <Card className="flex flex-col gap-2">
        <h2 className="font-heading text-2xl">{data.name}</h2>
        <p>
          {data.status === 'paused' ? 'Paused. ' : ''}
          At most {data.maxSteps} {data.maxSteps === 1 ? 'step' : 'steps'} per person
          {data.quietStartHour === null
            ? ', no quiet hours.'
            : `, quiet ${String(data.quietStartHour).padStart(2, '0')}:00–${String(data.quietEndHour).padStart(2, '0')}:00 in the person's time zone when known.`}
          {data.projectName ? ` Project: ${data.projectName}.` : ''}
        </p>
        <ol className="list-decimal pl-6">
          {data.steps.map((step) => (
            <li key={step.position}>
              {step.templateName} v{step.templateVersion}, {step.position === 1 ? 'sent' : 'then'}{' '}
              {step.delayDays === 0 ? 'right away' : `after ${step.delayDays} days`}
            </li>
          ))}
        </ol>
      </Card>

      <Card className="flex flex-col gap-2">
        <h2 className="font-heading text-xl">Funnel</h2>
        <dl aria-label="Funnel" className="grid gap-1 sm:grid-cols-[12rem_1fr]">
          <dt>Enrolled</dt>
          <dd>{funnel.enrolled}</dd>
          {data.steps.map((step) => {
            const row = funnel.sentByStep.find(({ position }) => position === step.position);
            return [
              <dt key={`t${step.position}`}>Sent step {step.position}</dt>,
              <dd key={`d${step.position}`}>
                {row?.sent ?? 0}
                {row?.unknown ? ` (${row.unknown} unknown)` : ''}
              </dd>,
            ];
          })}
          <dt>Opened link</dt>
          <dd>{funnel.openedLink}</dd>
          <dt>Signed up</dt>
          <dd>{funnel.signedUp}</dd>
          <dt>Still going</dt>
          <dd>{funnel.active}</dd>
          <dt>Finished</dt>
          <dd>{funnel.completed}</dd>
          <dt>Stopped</dt>
          <dd>
            {funnel.stopped
              .map(({ reason, count }) => `${STOP_LABELS[reason] ?? reason}: ${count}`)
              .join(', ') || 'None'}
          </dd>
        </dl>
        <ActionRow>
          <Button
            onClick={() =>
              act(async () => {
                await scope.rpc.sequences.runDue.mutate();
                return 'Due steps queued. Refresh in a moment.';
              })
            }
          >
            Run due steps now
          </Button>
          <Button
            onClick={() =>
              act(async () => {
                const result = await scope.rpc.sequences.advanceClock.mutate({
                  sequenceId,
                  days: 1,
                });
                return result.advanced
                  ? 'Moved this sequence one day forward and queued due steps.'
                  : 'Not available in production.';
              })
            }
          >
            Advance 1 day (demo)
          </Button>
          <Button
            onClick={() =>
              act(async () => {
                await scope.rpc.sequences.setStatus.mutate({
                  sequenceId,
                  status: data.status === 'active' ? 'paused' : 'active',
                });
                return data.status === 'active' ? 'Paused.' : 'Resumed.';
              })
            }
          >
            {data.status === 'active' ? 'Pause sequence' : 'Resume sequence'}
          </Button>
          <Button
            onClick={() => {
              people.reload();
              void view.refetch();
            }}
          >
            Refresh
          </Button>
        </ActionRow>
        {message && <p role="status">{message}</p>}
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="flex flex-col gap-3">
          <h2 className="font-heading text-xl">Enroll from the prospects list</h2>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setApplied({ search: search.trim(), status });
            }}
          >
            <Field label="Search prospects">
              <Input
                value={search}
                maxLength={100}
                onChange={(event) => setSearch(event.target.value)}
              />
            </Field>
            <Field label="Status">
              <Select
                value={status}
                options={[
                  { value: '', label: 'Any status' },
                  ...STATUSES.map((value) => ({ value, label: value.replaceAll('_', ' ') })),
                ]}
                onChange={(event) => setStatus(event.target.value)}
              />
            </Field>
            <Button type="submit">Search</Button>
          </form>
          <ul className="flex max-h-80 flex-col gap-2 overflow-y-auto">
            {(candidates.data?.items ?? []).map((row) => (
              <li key={row.id}>
                <Checkbox
                  label={`${row.name} (${row.displayId})`}
                  checked={selected.includes(row.id)}
                  onCheckedChange={(checked) =>
                    setSelected((current) =>
                      checked
                        ? [...current, row.id].slice(0, 200)
                        : current.filter((id) => id !== row.id),
                    )
                  }
                />
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              disabled={selected.length === 0}
              onClick={() => enroll({ prospectIds: selected })}
            >
              Enroll {selected.length} {selected.length === 1 ? 'person' : 'people'}
            </Button>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Save this search as a filter">
              <Input
                value={filterName}
                maxLength={100}
                onChange={(event) => setFilterName(event.target.value)}
              />
            </Field>
            <Button
              disabled={filterName.trim() === ''}
              onClick={() =>
                act(async () => {
                  await scope.rpc.sequences.saveFilter.mutate({
                    name: filterName,
                    ...(applied.search ? { search: applied.search } : {}),
                    ...(applied.status
                      ? { status: applied.status as (typeof STATUSES)[number] }
                      : {}),
                  });
                  setFilterName('');
                  await filters.refetch();
                  return 'Filter saved.';
                })
              }
            >
              Save filter
            </Button>
          </div>
        </Card>
        <Card className="flex flex-col gap-3">
          <h2 className="font-heading text-xl">Enroll from a saved filter</h2>
          <Field label="Saved filter">
            <Select
              value={filterId}
              placeholder="Pick a filter"
              options={(filters.data ?? []).map((filter) => ({
                value: filter.id,
                label: `${filter.name}${filter.search ? `: “${filter.search}”` : ''}${filter.status ? `, ${filter.status}` : ''}`,
              }))}
              onChange={(event) => setFilterId(event.target.value)}
            />
          </Field>
          <div>
            <Button disabled={filterId === ''} onClick={() => enroll({ filterId })}>
              Enroll everyone it finds
            </Button>
          </div>
          {results.length > 0 && (
            <ul role="status" aria-label="Enrolment results">
              {results.map((result) => (
                <li key={result.name}>
                  {result.name}: {ENROLL_OUTCOMES[result.outcome] ?? result.outcome}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <TableToolbar
        search={{
          label: 'Search people in this sequence',
          value: peopleParams.searchText,
          onChange: peopleParams.setSearch,
        }}
        filters={
          <FilterChips
            label="Enrolment state"
            options={ENROLMENT_STATES}
            value={peopleState}
            onChange={(value) => peopleParams.setFilter('state', value)}
          />
        }
      />
      <DataTable
        label="People in this sequence"
        {...cursorTableProps(people, (error) => describeProblem(error).message)}
        empty={{
          title: peopleParams.search || peopleState ? 'Nobody matches.' : 'Nobody is enrolled yet.',
        }}
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.name}
        columns={[
          { id: 'name', header: 'Person', cell: (row) => `${row.name} (${row.displayId})` },
          {
            id: 'state',
            header: 'State',
            cell: (row) =>
              row.state === 'stopped'
                ? `Stopped: ${STOP_LABELS[row.stopReason ?? ''] ?? row.stopReason}`
                : row.state === 'active'
                  ? `Step ${row.nextStep} due ${at(row.nextDueAt)}`
                  : row.state === 'sending'
                    ? `Sending step ${row.nextStep}`
                    : 'Finished',
          },
          { id: 'sent', header: 'Emails sent', cell: (row) => row.sent },
          { id: 'opened', header: 'Opened link', cell: (row) => (row.openedLink ? 'Yes' : 'No') },
          { id: 'zone', header: 'Time zone', cell: (row) => row.timeZone ?? 'Unknown' },
          {
            id: 'actions',
            header: 'Actions',
            cell: (row) =>
              row.state === 'active' || row.state === 'sending' ? (
                <Button
                  size="sm"
                  onClick={() =>
                    act(async () => {
                      await scope.rpc.sequences.markReplied.mutate({ enrollmentId: row.id });
                      return `${row.name} marked as replied.`;
                    })
                  }
                >
                  Mark replied
                </Button>
              ) : null,
          },
        ]}
      />
    </div>
  );
}
