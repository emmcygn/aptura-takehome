import {
  ActionRow,
  Button,
  ButtonLink,
  CardSkeleton,
  ErrorState,
  Loading,
  useToast,
} from '@aptura/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { AccessBoundary } from '../../access';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { InviteSelectedDialog } from './invite-selected-dialog';
import { MatchCard, PipelineCard } from './pipeline-card';
import { PipelineColumn } from './pipeline-column';
import type { ColumnId, PipelineCardData } from './project-pipeline.types';
import { ScheduleCallDialog } from './schedule-call-dialog';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const COLUMNS: { id: Exclude<ColumnId, 'out'>; label: string }[] = [
  { id: 'matched', label: 'Matched' },
  { id: 'invited', label: 'Invited' },
  { id: 'test', label: 'Test' },
  { id: 'identity', label: 'ID check' },
  { id: 'bank', label: 'Bank' },
  { id: 'terms', label: 'Terms' },
  { id: 'ready', label: 'Ready' },
  { id: 'staffed', label: 'Staffed' },
];
const CHASEABLE = new Set<ColumnId>(['invited', 'test', 'identity', 'bank', 'terms']);

export default function Page({ params }: PageProps) {
  const projectId = params.projectId ?? '';
  if (!UUID.test(projectId)) {
    return <ErrorState title="This project does not exist" message="The board link is invalid." />;
  }
  return (
    <AccessBoundary subject="this project pipeline">
      <ProjectPipeline projectId={projectId} />
    </AccessBoundary>
  );
}

function ProjectPipeline({ projectId }: { projectId: string }) {
  const { rpc, query } = usePrivateApi();
  const cache = useQueryClient();
  const toast = useToast();
  const [matchesLoaded, setMatchesLoaded] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [inviteOpen, setInviteOpen] = useState(false);
  const [callOpen, setCallOpen] = useState(false);
  const [callExpertIds, setCallExpertIds] = useState<string[]>([]);
  const [outOpen, setOutOpen] = useState(false);
  const [matchLimit, setMatchLimit] = useState(10);
  const pipeline = useQuery(
    query(['project-pipeline', projectId], (api, signal) =>
      api.projects.pipeline.query({ projectId }, { signal }),
    ),
  );
  const matches = useQuery({
    ...query(['project-matches', projectId], (api, signal) =>
      api.projects.matches.query({ projectId, limit: 20 }, { signal }),
    ),
    enabled: matchesLoaded,
  });
  const chase = useMutation({
    mutationFn: (expertIds: string[]) => rpc.projects.chase.mutate({ projectId, expertIds }),
    onSuccess: (result) => {
      toast({
        title: `${result.queued} ${result.queued === 1 ? 'reminder' : 'reminders'} queued`,
        description:
          result.alreadySent + result.skipped.length === 0
            ? undefined
            : `${result.alreadySent} already sent today · ${result.skipped.length} skipped`,
      });
      void cache.invalidateQueries({ queryKey: ['project-pipeline', projectId] });
    },
    onError: (error) => toast({ tone: 'danger', title: describeProblem(error).message }),
  });
  useEffect(() => {
    if (matches.data === undefined) return;
    const visible = new Set(matches.data.rows.map(({ expertId }) => expertId));
    setSelected((current) => new Set([...current].filter((id) => visible.has(id))));
  }, [matches.data]);
  if (pipeline.isPending) {
    return (
      <Loading label="Loading project pipeline…">
        <CardSkeleton />
      </Loading>
    );
  }
  if (pipeline.isError) {
    return (
      <ErrorState
        title="Could not load this pipeline"
        message={describeProblem(pipeline.error).message}
        onRetry={() => pipeline.refetch()}
      />
    );
  }
  const data = pipeline.data;
  const cards = data.cards as PipelineCardData[];
  const matched = matches.data?.rows ?? [];
  const openOneToOne = (expertId: string) => {
    setCallExpertIds([expertId]);
    setCallOpen(true);
  };
  const chaseColumn = (column: PipelineCardData['column']) =>
    chase.mutate(cards.filter((card) => card.column === column).map(({ expertId }) => expertId));
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm">
            <a href="/projects">All projects</a>
          </p>
          <h1 className="font-heading text-3xl wrap-anywhere">{data.project.name}</h1>
          <p className="text-ink-muted">{data.project.clientName ?? 'Client not set'}</p>
        </div>
        <ActionRow>
          <Button onClick={() => setMatchesLoaded(true)}>Load matches</Button>
          <Button
            variant="primary"
            onClick={() => {
              setCallExpertIds([]);
              setCallOpen(true);
            }}
          >
            Schedule call
          </Button>
        </ActionRow>
      </div>
      <nav aria-label="Project" className="flex flex-wrap gap-3 border-b border-line pb-3 text-sm">
        <a href={`/projects/${projectId}`}>Details</a>
        <a href={`/projects/${projectId}/staffing`}>Staffing</a>
        <a href={`/projects/${projectId}/pipeline`} aria-current="page" className="font-medium">
          Pipeline
        </a>
      </nav>
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <span>
          Target pass rate{' '}
          {data.project.targetPassRatePct === null
            ? 'not set'
            : `${data.project.targetPassRatePct}%`}
        </span>
        <span>
          Actual {data.actualPassRate.passed} of {data.actualPassRate.decided} decided
          {data.actualPassRate.percent === null ? '' : ` (${data.actualPassRate.percent}%)`}
        </span>
        <span>
          Staffed {data.counts.staffed}
          {data.project.headcountTarget === null ? '' : ` of ${data.project.headcountTarget}`}
        </span>
        <span>
          {data.project.daysLeft === null ? 'No end date' : `${data.project.daysLeft} days left`}
        </span>
      </p>
      {data.capped && (
        <p role="status" className="rounded-lg bg-warning-soft p-3">
          Showing the first 300 linked experts for this project.
        </p>
      )}
      {matchesLoaded && matches.isPending && <p role="status">Loading ranked matches…</p>}
      {matches.isError && (
        <ErrorState
          title="Could not load matches"
          message={describeProblem(matches.error).message}
          onRetry={() => matches.refetch()}
        />
      )}
      <p className="text-sm font-medium text-ink-muted min-[1280px]:hidden" aria-hidden="true">
        Scroll horizontally to see all 8 stages →
      </p>
      <div
        className="flex min-w-0 items-start gap-2 overflow-x-auto pb-4"
        data-testid="project-pipeline-board"
      >
        {COLUMNS.map(({ id, label }) => {
          const columnCards = id === 'matched' ? [] : cards.filter((card) => card.column === id);
          const count = id === 'matched' ? matched.length : columnCards.length;
          return (
            <PipelineColumn
              key={id}
              title={label}
              count={count}
              scrollable={id === 'matched'}
              onChaseAll={id !== 'matched' && CHASEABLE.has(id) ? () => chaseColumn(id) : undefined}
            >
              {id === 'matched'
                ? matched.slice(0, matchLimit).map((card) => (
                    <MatchCard
                      key={card.expertId}
                      card={card}
                      selected={selected.has(card.expertId)}
                      onSelect={(on) =>
                        setSelected((current) => {
                          const next = new Set(current);
                          if (on) next.add(card.expertId);
                          else next.delete(card.expertId);
                          return next;
                        })
                      }
                    />
                  ))
                : columnCards.map((card) => (
                    <PipelineCard
                      key={card.expertId}
                      card={card}
                      projectId={projectId}
                      onChase={
                        CHASEABLE.has(card.column) ? () => chase.mutate([card.expertId]) : undefined
                      }
                      onCall={() => openOneToOne(card.expertId)}
                    />
                  ))}
              {id === 'matched' && selected.size > 0 && (
                <Button variant="primary" onClick={() => setInviteOpen(true)}>
                  Invite selected ({selected.size})
                </Button>
              )}
              {id === 'matched' && matchLimit < matched.length && (
                <Button onClick={() => setMatchLimit((value) => value + 10)}>Show more</Button>
              )}
            </PipelineColumn>
          );
        })}
      </div>
      <section className="border-t border-line pt-4">
        <Button onClick={() => setOutOpen((value) => !value)} aria-expanded={outOpen}>
          Out: {data.counts.out}
        </Button>
        {outOpen && (
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {cards
              .filter(({ column }) => column === 'out')
              .map((card) => (
                <PipelineCard
                  key={card.expertId}
                  card={card}
                  projectId={projectId}
                  onCall={() => openOneToOne(card.expertId)}
                />
              ))}
          </div>
        )}
      </section>
      <InviteSelectedDialog
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        projectId={projectId}
        targetPassRatePct={data.project.targetPassRatePct}
        job={data.mainJob}
        expertIds={[...selected]}
      />
      <ScheduleCallDialog
        open={callOpen}
        onOpenChange={setCallOpen}
        projectId={projectId}
        projectName={data.project.name}
        cards={cards}
        initialExpertIds={callExpertIds}
      />
      <div>
        <ButtonLink href={`/projects/${projectId}`}>Back to project</ButtonLink>
      </div>
    </div>
  );
}
