import { Button, Card, DataTable, Field, Input, Select } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { SequencesGate, STOP_LABELS } from './sequences-ui';

/** Outreach sequences: each one's funnel, and a form to create one from builder templates. */
export default function SequencesPage() {
  return (
    <SequencesGate>
      <Sequences />
    </SequencesGate>
  );
}

const HOURS = Array.from({ length: 24 }, (_, hour) => ({
  value: String(hour),
  label: `${String(hour).padStart(2, '0')}:00`,
}));

const CREATE_PROBLEMS: Record<string, string> = {
  template_version_not_found: 'A step template no longer exists.',
  project_not_found: 'That project no longer exists.',
  project_variable_needs_project: 'A step uses {{projectName}}: pick a project.',
};

function Sequences() {
  const scope = usePrivateApi();
  const sequences = useQuery(
    scope.query(['sourcing', 'sequences'], (rpc, signal) =>
      rpc.sequences.list.query(undefined, { signal }),
    ),
  );
  const templates = useQuery(
    scope.query(['sourcing', 'builder-templates'], (rpc, signal) =>
      rpc.sequences.templates.query(undefined, { signal }),
    ),
  );
  const projects = useQuery(
    scope.query(['projects', 'opsList'], (rpc, signal) =>
      rpc.projects.opsList.query(undefined, { signal }),
    ),
  );
  const [name, setName] = useState('');
  const [steps, setSteps] = useState<{ templateVersionId: string; delayDays: string }[]>([
    { templateVersionId: '', delayDays: '0' },
  ]);
  const [maxSteps, setMaxSteps] = useState('');
  const [quietStart, setQuietStart] = useState('21');
  const [quietEnd, setQuietEnd] = useState('8');
  const [projectId, setProjectId] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const templateOptions = (templates.data?.builder ?? []).map((row) => ({
    value: row.latestVersionId,
    label: `${row.name} (v${row.version})`,
  }));

  async function create() {
    setCreating(true);
    setMessage(null);
    try {
      const result = await scope.rpc.sequences.create.mutate({
        name,
        maxSteps: Number(maxSteps || steps.length),
        steps: steps.map((step) => ({
          templateVersionId: step.templateVersionId,
          delayDays: Math.max(0, Math.floor(Number(step.delayDays) || 0)),
        })),
        ...(quietStart === '' || quietEnd === ''
          ? {}
          : { quietHours: { startHour: Number(quietStart), endHour: Number(quietEnd) } }),
        ...(projectId === '' ? {} : { projectId }),
      });
      if (!result.ok) {
        setMessage(CREATE_PROBLEMS[result.problem] ?? result.problem);
        return;
      }
      setMessage(`Created ${name}.`);
      setName('');
      setSteps([{ templateVersionId: '', delayDays: '0' }]);
      await sequences.refetch();
    } catch (error) {
      setMessage(describeProblem(error).message);
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p>
        A sequence sends builder templates in order, a set number of days apart, at most one email
        per person per day. It stops for anyone who replies, signs up, unsubscribes or bounces, and
        waits out quiet hours where we know the person&apos;s time zone.
      </p>
      <DataTable
        label="Sequences"
        rows={sequences.data ?? []}
        status={sequences.isError ? 'error' : sequences.isPending ? 'loading' : 'ready'}
        error={{
          message: describeProblem(sequences.error).message,
          onRetry: () => sequences.refetch(),
        }}
        empty={{ title: 'No sequences yet.' }}
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.name}
        getRowHref={(row) => `/outreach/sequences/${row.id}`}
        columns={[
          { id: 'name', header: 'Sequence', cell: (row) => row.name },
          {
            id: 'steps',
            header: 'Steps',
            cell: (row) =>
              `${row.steps} (max ${row.maxSteps})${row.status === 'paused' ? ', paused' : ''}`,
          },
          { id: 'enrolled', header: 'Enrolled', cell: (row) => row.funnel.enrolled },
          {
            id: 'sent',
            header: 'Sent per step',
            cell: (row) =>
              row.funnel.sentByStep
                .map(({ position, sent }) => `${position}: ${sent}`)
                .join(', ') || '—',
          },
          { id: 'opened', header: 'Opened link', cell: (row) => row.funnel.openedLink },
          { id: 'signed', header: 'Signed up', cell: (row) => row.funnel.signedUp },
          {
            id: 'stopped',
            header: 'Stopped',
            cell: (row) =>
              row.funnel.stopped
                .map(({ reason, count }) => `${STOP_LABELS[reason] ?? reason}: ${count}`)
                .join(', ') || '—',
          },
        ]}
      />
      <Card className="flex flex-col gap-3">
        <h2 className="font-heading text-xl">New sequence</h2>
        {templateOptions.length === 0 && <p>Save a template on the Email templates page first.</p>}
        <Field label="Sequence name">
          <Input value={name} maxLength={100} onChange={(event) => setName(event.target.value)} />
        </Field>
        <ol className="flex flex-col gap-2">
          {steps.map((step, index) => (
            <li key={index} className="grid gap-2 sm:grid-cols-[1fr_10rem_auto] sm:items-end">
              <Field label={`Step ${index + 1} template`}>
                <Select
                  value={step.templateVersionId}
                  placeholder="Pick a template"
                  options={templateOptions}
                  onChange={(event) =>
                    setSteps((current) =>
                      current.map((row, at) =>
                        at === index ? { ...row, templateVersionId: event.target.value } : row,
                      ),
                    )
                  }
                />
              </Field>
              <Field label={`Step ${index + 1} delay in days`}>
                <Input
                  type="number"
                  min={0}
                  max={60}
                  value={step.delayDays}
                  onChange={(event) =>
                    setSteps((current) =>
                      current.map((row, at) =>
                        at === index ? { ...row, delayDays: event.target.value } : row,
                      ),
                    )
                  }
                />
              </Field>
              <Button
                disabled={steps.length === 1}
                onClick={() => setSteps((current) => current.filter((_, at) => at !== index))}
              >
                Remove step {index + 1}
              </Button>
            </li>
          ))}
        </ol>
        <div>
          <Button
            disabled={steps.length >= 10}
            onClick={() =>
              setSteps((current) => [...current, { templateVersionId: '', delayDays: '3' }])
            }
          >
            Add step
          </Button>
        </div>
        <div className="grid gap-2 sm:grid-cols-4">
          <Field label="Max steps per person" hint="Blank means every step.">
            <Input
              type="number"
              min={1}
              max={steps.length}
              value={maxSteps}
              onChange={(event) => setMaxSteps(event.target.value)}
            />
          </Field>
          <Field label="Quiet from">
            <Select
              value={quietStart}
              options={[{ value: '', label: 'No quiet hours' }, ...HOURS]}
              onChange={(event) => setQuietStart(event.target.value)}
            />
          </Field>
          <Field label="Quiet until">
            <Select
              value={quietEnd}
              options={[{ value: '', label: 'No quiet hours' }, ...HOURS]}
              onChange={(event) => setQuietEnd(event.target.value)}
            />
          </Field>
          <Field label="Project (optional)">
            <Select
              value={projectId}
              options={[
                { value: '', label: 'No project' },
                ...(projects.data?.projects ?? []).map((project) => ({
                  value: project.id,
                  label: project.name,
                })),
              ]}
              onChange={(event) => setProjectId(event.target.value)}
            />
          </Field>
        </div>
        <div>
          <Button
            variant="primary"
            loading={creating}
            disabled={name.trim() === '' || steps.some((step) => step.templateVersionId === '')}
            onClick={create}
          >
            Create sequence
          </Button>
        </div>
        {message && <p role="status">{message}</p>}
      </Card>
    </div>
  );
}
