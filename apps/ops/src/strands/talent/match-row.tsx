import { Badge, Button, TextLink } from '@aptura/ui';
import { useId, useState } from 'react';
import type { MatchCheck, MatchRow } from './talent-types';
import { isUuid, points } from './talent-support';

const CHECK_WORDS = { pass: 'Met', fail: 'Not met', unknown: 'Needs checking' } as const;
const CHECK_TONES = { pass: 'success', fail: 'danger', unknown: 'warning' } as const;

/** Tenths as whole numbers, so adding points never drifts. */
const tenths = (value: number) => Math.round(value * 10);

export function scoreAddsUp(row: Pick<MatchRow, 'parts' | 'score'>) {
  const used = row.parts.filter((part) => part.points !== null);
  return (
    used.length > 0 &&
    used.reduce((sum, part) => sum + tenths(part.points ?? 0), 0) === tenths(row.score)
  );
}

function CheckBadge({ check }: { check: MatchCheck }) {
  return <Badge tone={CHECK_TONES[check.state]}>{CHECK_WORDS[check.state]}</Badge>;
}

export function MatchRowCard({ row }: { row: MatchRow }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const attention = row.checks.filter((check) => check.state !== 'pass');
  // A part that this project doesn't use has no points.
  const parts = row.parts.filter((part) => part.points !== null && part.maxPoints !== null);
  const link = isUuid(row.expertId) ? `/profiles/experts/${row.expertId}` : null;

  return (
    <li className="min-w-0 rounded-xl border border-line bg-canvas p-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span
            role="img"
            aria-label={`Position ${row.position}`}
            className="flex min-h-8 min-w-8 shrink-0 items-center justify-center rounded-md border border-line px-1 font-mono text-xs font-medium text-ink tabular-nums"
          >
            {row.position}
          </span>
          <h4 className="min-w-0 font-semibold wrap-anywhere">
            {link ? <TextLink href={link}>{row.name}</TextLink> : row.name}
          </h4>
        </div>
        <p className="text-right">
          <span className="text-sm text-ink-muted">Score </span>
          <span className="text-xl font-semibold tabular-nums">{points(row.score)}</span>
        </p>
      </div>

      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-ink-muted" aria-label="Score parts">
        {parts.map((part) => (
          <li key={part.key} className="tabular-nums">
            {part.label} <strong className="font-semibold">{points(part.points ?? 0)}</strong>/
            {points(part.maxPoints ?? 0)}
          </li>
        ))}
      </ul>

      <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
        <span>
          {row.freeHours === null
            ? 'Hours available for ranking not known'
            : `${row.freeHours} hours available for ranking each week`}
        </span>
        {!row.onboarded && <Badge tone="info">No ready or staffed application</Badge>}
        {row.availability !== undefined && row.availability.status !== 'available' && (
          <Badge tone={row.availability.status === 'unavailable' ? 'danger' : 'warning'}>
            {row.availability.status === 'unavailable'
              ? row.availability.returnsOn === null
                ? 'Not available'
                : `Not available until ${row.availability.returnsOn}`
              : 'Outside their available dates'}
          </Badge>
        )}
      </div>

      {attention.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1.5 text-sm" aria-label="Checks to look at">
          {attention.map((check) => (
            <li key={check.key} className="flex flex-wrap items-center gap-2">
              <CheckBadge check={check} />
              <span className="min-w-0 wrap-anywhere">{check.label}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-3">
        <Button
          size="sm"
          aria-expanded={open}
          aria-controls={panel}
          aria-label={`Why? for ${row.name}`}
          onClick={() => setOpen((value) => !value)}
        >
          Why?
        </Button>
      </div>

      <div
        id={panel}
        hidden={!open}
        className="mt-3 flex flex-col gap-4 rounded-lg border border-line-soft bg-subtle p-3 text-sm sm:p-4 [&[hidden]]:hidden"
      >
        <section aria-label={`How ${row.name}'s score adds up`}>
          <h5 className="font-semibold">How the score adds up</h5>
          <ul className="mt-1 flex flex-col gap-0.5">
            {parts.map((part) => (
              <li key={part.key} className="flex justify-between gap-3 tabular-nums">
                <span>{part.label}</span>
                <span>
                  {points(part.points ?? 0)} out of {points(part.maxPoints ?? 0)}
                </span>
              </li>
            ))}
            <li className="flex justify-between gap-3 border-t border-line pt-1 font-semibold tabular-nums">
              <span>Score</span>
              <span>{points(row.score)}</span>
            </li>
          </ul>
          {scoreAddsUp(row) ? (
            <p className="mt-1 text-ink-muted">The points above add up to the score.</p>
          ) : (
            <p role="alert" className="mt-1 text-danger-ink">
              These points don't add up to the score. Please tell the team.
            </p>
          )}
        </section>

        <section aria-label={`Reasons for ${row.name}'s score`}>
          <h5 className="font-semibold">Reasons</h5>
          <ul className="mt-1 flex flex-col gap-2">
            {row.reasons.map((reason, index) => (
              <li key={`${reason.label}-${index}`} className="min-w-0">
                <p className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="font-medium wrap-anywhere">{reason.label}</span>
                  <span className="tabular-nums">
                    {reason.weight === 0 ? '0.0 points' : `+${points(reason.weight)} points`}
                  </span>
                </p>
                <p className="text-ink-muted wrap-anywhere">{reason.detail}</p>
              </li>
            ))}
          </ul>
        </section>

        <section aria-label={`Checks for ${row.name}`}>
          <h5 className="font-semibold">Checks</h5>
          <ul className="mt-1 flex flex-col gap-3">
            {row.checks.map((check) => (
              <li key={check.key} className="flex min-w-0 flex-wrap items-center gap-2">
                <CheckBadge check={check} />
                <span className="min-w-0 wrap-anywhere">{check.label}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </li>
  );
}
