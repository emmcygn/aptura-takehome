import { Badge, Button, ButtonLink, Card, Checkbox, formatDateTime } from '@aptura/ui';
import type { MatchCardData, PipelineCardData } from './project-pipeline.types';

const CHIP_LABELS = { identity: 'ID', bank: 'Bank', test: 'Test', terms: 'Terms' } as const;
const CHIP_MARK = { done: '●', missing: '○', stale: '◐' } as const;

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
    <Card className="flex flex-col gap-2 p-2.5">
      <Checkbox
        checked={selected}
        onChange={(event) => onSelect(event.target.checked)}
        label={`Select ${card.name}`}
      />
      <div>
        <h3 className="font-heading text-base wrap-anywhere">{card.name}</h3>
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
    <Card className="flex flex-col gap-2 p-2.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="font-heading text-base wrap-anywhere">{card.name}</h3>
        <Badge
          className="max-w-full text-[0.625rem] wrap-anywhere"
          tone={card.source === 'Past expert' ? 'info' : 'neutral'}
        >
          {card.source}
        </Badge>
      </div>
      <p className="text-xs text-ink-muted">
        {card.daysInColumn === 0
          ? 'Moved here today'
          : `${card.daysInColumn} ${card.daysInColumn === 1 ? 'day' : 'days'} here`}
      </p>
      <ul className="flex flex-wrap gap-0.5" aria-label="Readiness">
        {(Object.keys(CHIP_LABELS) as (keyof typeof CHIP_LABELS)[]).map((key) => (
          <li key={key}>
            <Badge
              tone={
                card.chips[key] === 'done'
                  ? 'success'
                  : card.chips[key] === 'stale'
                    ? 'warning'
                    : 'neutral'
              }
            >
              {CHIP_LABELS[key]} {CHIP_MARK[card.chips[key]]}
            </Badge>
          </li>
        ))}
      </ul>
      {card.lastChasedAt !== null && (
        <p className="text-xs text-ink-muted">
          Chased{' '}
          {formatDateTime(card.lastChasedAt, {
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          })}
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
      <div className="flex flex-wrap gap-1">
        {onChase !== undefined && <Button onClick={onChase}>Chase</Button>}
        <Button onClick={onCall}>1:1</Button>
        {card.column === 'test' && card.heldResult && (
          <ButtonLink href="/assessments/held">Review</ButtonLink>
        )}
        {card.column === 'terms' && card.applicationId !== null && (
          <ButtonLink href={`/applications/${card.applicationId}/offer`}>Send offer</ButtonLink>
        )}
        {card.column === 'ready' && (
          <ButtonLink href={`/projects/${projectId}/staffing`}>Assign</ButtonLink>
        )}
        <ButtonLink href={`/experts/${card.expertId}`}>Open</ButtonLink>
      </div>
    </Card>
  );
}
