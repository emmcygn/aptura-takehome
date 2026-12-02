import {
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Loading,
  Select,
  TextLink,
  TextSkeleton,
  useToast,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { QualityNav } from './quality.page';
import type { QualityRubrics } from './quality-support';
import { AccessBoundary, LoadProblem } from './talent-support';

/** Every rubric the AI assessor can grade with, and a form to start one. */
export default function QualityRubricsPage(_props: PageProps) {
  return (
    <AccessBoundary subject="the rubrics">
      <Rubrics />
    </AccessBoundary>
  );
}

function Rubrics() {
  const scope = usePrivateApi();
  const list = useQuery({
    ...scope.query(['quality', 'rubrics'], (rpc, signal) =>
      rpc.quality.rubrics.query(undefined, { signal }),
    ),
    gcTime: 0,
  });
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <QualityNav current="/quality/rubrics" />
      <p className="text-ink-muted">
        A rubric tells the AI assessor how to grade one kind of work. Each criterion has its own
        scale and a description of what the work shows at every level. Anchors are example answers
        placed on the rubric; calibrating scores them and shows where the assessor disagrees.
      </p>
      {list.isPending ? (
        <Loading label="Loading rubrics…">
          <TextSkeleton />
        </Loading>
      ) : list.isError ? (
        <LoadProblem error={list.error} subject="the rubrics" onRetry={() => list.refetch()} />
      ) : (
        <>
          {list.data.rubrics.length === 0 ? (
            <EmptyState title="No rubrics yet" />
          ) : (
            <ul aria-label="Rubrics" className="flex list-none flex-col gap-2 p-0">
              {list.data.rubrics.map((rubric) => (
                <li key={rubric.id}>
                  <Card className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                    <TextLink href={`/quality/rubrics/${rubric.id}`}>{rubric.name}</TextLink>
                    <span className="text-ink-muted">{rubric.scope}</span>
                    <span className="text-ink-muted tabular-nums">
                      {rubric.versions === 1 ? '1 version' : `${rubric.versions} versions`}
                    </span>
                  </Card>
                </li>
              ))}
            </ul>
          )}
          <CreateRubric rubrics={list.data.rubrics} />
        </>
      )}
    </div>
  );
}

function CreateRubric({ rubrics }: { rubrics: QualityRubrics['rubrics'] }) {
  const scope = usePrivateApi();
  const toast = useToast();
  const navigate = useNavigate();
  const projects = useQuery({
    ...scope.query(['quality', 'target-projects'], (rpc, signal) =>
      rpc.quality.targetProjects.query(undefined, { signal }),
    ),
    gcTime: 0,
  });
  const [name, setName] = useState('');
  const [scopeKind, setScopeKind] = useState<'task' | 'project'>('task');
  const [taskType, setTaskType] = useState('');
  const [projectId, setProjectId] = useState('');
  const [from, setFrom] = useState('');

  async function create() {
    try {
      const created = await scope.rpc.quality.createRubric.mutate({
        name,
        ...(scopeKind === 'project' ? { projectId } : { taskType }),
        ...(from === '' ? {} : { fromVersionId: from }),
      });
      toast({ tone: 'success', title: `Created ${name.trim()}` });
      await navigate({ to: `/quality/rubrics/${created.rubricId}` });
    } catch (error) {
      toast({ tone: 'danger', title: describeProblem(error).message });
    }
  }

  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <h2 className="font-heading text-xl">New rubric</h2>
      <Field label="Rubric name" hint="3 to 80 characters.">
        <Input value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Field label="Used for">
        <Select
          value={scopeKind}
          onChange={(event) => setScopeKind(event.target.value as 'task' | 'project')}
          options={[
            { value: 'task', label: 'A kind of task, on any project' },
            { value: 'project', label: 'One project' },
          ]}
        />
      </Field>
      {scopeKind === 'task' ? (
        <Field label="Task type" hint="Lower-case letters, digits and _, e.g. protocol_review.">
          <Input value={taskType} onChange={(event) => setTaskType(event.target.value)} />
        </Field>
      ) : (
        <Field label="Project">
          <Select
            value={projectId}
            placeholder="Choose a project"
            onChange={(event) => setProjectId(event.target.value)}
            options={(projects.data?.projects ?? []).map(({ id, name: label }) => ({
              value: id,
              label,
            }))}
          />
        </Field>
      )}
      <Field
        label="Start from"
        hint="Copying a well-written rubric is the quickest way to a good one."
      >
        <Select
          value={from}
          onChange={(event) => setFrom(event.target.value)}
          options={[
            { value: '', label: 'A blank rubric' },
            ...rubrics.flatMap((rubric) =>
              rubric.latestVersionId === null
                ? []
                : [
                    {
                      value: rubric.latestVersionId,
                      label: `A copy of ${rubric.name} (v${rubric.latest})`,
                    },
                  ],
            ),
          ]}
        />
      </Field>
      <div>
        <Button variant="primary" onClick={create} loadingLabel="Creating…">
          Create rubric
        </Button>
      </div>
    </Card>
  );
}
