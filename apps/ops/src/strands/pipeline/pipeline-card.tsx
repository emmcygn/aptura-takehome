import { Badge, Button, ButtonLink, Card, Checkbox, formatDateTime } from '@aptura/ui';

function chasedLabel(at: Date | string, now = Date.now()): string {
  const days = Math.floor((now - new Date(at).getTime()) / 86_400_000);
  if (days <= 0) return 'Chased today';
  if (days === 1) return 'Chased yesterday';
  return `Chased ${days}d ago`;
}
import type { MatchCardData, PipelineCardData } from './project-pipeline.types';

const CHIP_LABELS = { identity: 'ID', bank: 'Bank', test: 'Test', terms: 'Terms' } as const;
const CHIP_STATE = { done: 'done', missing: 'to do', stale: 'needs refreshing' } as const;

export function MatchCard({
  card,
  selected,
  onSelect,
}: {
  card: MatchCardData;
  selected: boolean;
  onSelect: (selected: boolean) => void;
}) {
  return (
    <Card className="flex flex-col gap-3 p-3">
      <Checkbox
        checked={selected}
        onChange={(event) => onSelect(event.target.checked)}
        label={`Select ${card.name}`}
      />
      <div>
        <h3 className="truncate font-heading text-base" title={card.name}>
          {card.name}
        </h3>
        <p className="text-sm font-medium">{Math.round(card.score * 100) / 100} fit</p>
      </div>
      <ul className="flex flex-col gap-1 text-[0.6875rem] text-ink-muted">
        {card.reasons.slice(0, 2).map((reason) => (
          <li key={`${reason.label}:${reason.detail}`}>{reason.label}</li>
        ))}
      </ul>
      <ButtonLink href={`/experts/${card.expertId}`}>Open</ButtonLink>
    </Card>
  );
}

export function PipelineCard({
  card,
  projectId,
  onChase,
  onCall,
}: {
  card: PipelineCardData;
  projectId: string;
  onChase?: () => void;
  onCall: () => void;
}) {
  return (
    <Card className="flex flex-col gap-3 p-3">
      <div className="flex flex-col gap-1.5">
        <h3 className="truncate font-heading text-base" title={card.name}>
          {card.name}
        </h3>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge tone={card.source === 'Past expert' ? 'info' : 'neutral'}>{card.source}</Badge>
          <span className="whitespace-nowrap text-xs text-ink-muted">
            {card.daysInColumn === 0
              ? 'Moved here today'
              : `${card.daysInColumn} ${card.daysInColumn === 1 ? 'day' : 'days'} here`}
          </span>
        </div>
      </div>
      <ul className="grid grid-cols-2 gap-1" aria-label="Readiness">
        {(Object.keys(CHIP_LABELS) as (keyof typeof CHIP_LABELS)[]).map((key) => (
          <li key={key}>
            <Badge
              className="w-full"
              tone={
                card.chips[key] === 'done'
                  ? 'success'
                  : card.chips[key] === 'stale'
                    ? 'warning'
                    : 'neutral'
              }
            >
              {CHIP_LABELS[key]}
              <span className="sr-only">: {CHIP_STATE[card.chips[key]]}</span>
            </Badge>
          </li>
        ))}
      </ul>
      {card.lastChasedAt !== null && (
        <p
          className="text-xs text-ink-muted"
          title={formatDateTime(card.lastChasedAt, {
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          })}
        >
          {chasedLabel(card.lastChasedAt)}
        </p>
      )}
      {card.nextCall !== null && (
        <p className="rounded-lg bg-subtle px-2 py-1.5 text-xs">
          Call{' '}
          {formatDateTime(card.nextCall.startsAt, {
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          })}
        </p>
      )}
      <div className="flex flex-wrap gap-1.5 border-t border-line pt-3">
        {onChase !== undefined && (
          <Button size="sm" onClick={onChase}>
            Chase
          </Button>
        )}
        <Button size="sm" onClick={onCall}>
          1:1
        </Button>
        {card.column === 'test' && card.heldResult && (
          <ButtonLink size="sm" href="/assessments/held">
            Review
          </ButtonLink>
        )}
        {card.column === 'terms' && card.applicationId !== null && (
          <ButtonLink size="sm" href={`/applications/${card.applicationId}/offer`}>
            Send offer
          </ButtonLink>
        )}
        {card.column === 'ready' && (
          <ButtonLink size="sm" href={`/projects/${projectId}/staffing`}>
            Assign
          </ButtonLink>
        )}
        <ButtonLink size="sm" href={`/experts/${card.expertId}`}>
          Open
        </ButtonLink>
      </div>
    </Card>
  );
}
