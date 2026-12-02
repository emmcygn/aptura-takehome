import { Badge, Button, cn, TextLink } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';

type Side = { id: string; displayId: string; name: string; headline: string | null };
export type Pair = { id: string; score: number; a: Side; b: Side };

const FIELDS = [
  ['Name', 'fullName'],
  ['Email', 'email'],
  ['LinkedIn', 'linkedin'],
  ['NPI', 'npi'],
  ['ORCID', 'orcid'],
  ['Phone', 'phone'],
  ['Employer', 'employer'],
  ['Title', 'title'],
] as const;
type Key = (typeof FIELDS)[number][1];
type RecordFields = Partial<Record<Key, string | null>>;

/** Every distinct value one person has for a field, across their source records. */
function valuesOf(records: readonly RecordFields[], key: Key): string[] {
  return [...new Set(records.map((record) => record[key]).filter((v): v is string => !!v))];
}

function useProspect(prospectId: string, enabled: boolean) {
  const scope = usePrivateApi();
  return useQuery({
    ...scope.query(['sourcing', 'prospect', prospectId], (rpc, signal) =>
      rpc.outreach.prospect.query({ prospectId }, { signal }),
    ),
    enabled,
  });
}

/**
 * One possible duplicate. Collapsed it is a single line; open, it shows both people side by
 * side, with matching values in green and differences in amber, so ops can merge right here.
 */
export function DuplicatePair({
  pair,
  busy,
  onDecide,
}: {
  pair: Pair;
  busy: boolean;
  onDecide: (decision: 'merge' | 'dismiss') => void;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const left = useProspect(pair.a.id, open);
  const right = useProspect(pair.b.id, open);
  const actions = (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="primary" loading={busy} onClick={() => onDecide('merge')}>
        Merge these two
      </Button>
      <Button
        size="sm"
        aria-disabled={busy || undefined}
        onClick={() => !busy && onDecide('dismiss')}
      >
        Keep apart
      </Button>
    </div>
  );

  return (
    <li className="flex flex-col gap-2 rounded-lg border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((now) => !now)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left hover:text-ink"
        >
          <span aria-hidden="true" className="text-ink-muted">
            {open ? '▾' : '▸'}
          </span>
          <span className="min-w-0 wrap-anywhere">
            <span className="font-medium">{pair.a.name}</span> and{' '}
            <span className="font-medium">{pair.b.name}</span>
            <span className="sr-only">{open ? ', hide comparison' : ', compare side by side'}</span>
          </span>
          <Badge tone="warning">Score {pair.score.toFixed(2)}</Badge>
        </button>
        {!open && actions}
      </div>
      {open && (
        <div id={panelId} className="flex flex-col gap-3">
          <Comparison pair={pair} left={left} right={right} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            {actions}
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Collapse
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

type ProspectQuery = ReturnType<typeof useProspect>;

function Comparison({
  pair,
  left,
  right,
}: {
  pair: Pair;
  left: ProspectQuery;
  right: ProspectQuery;
}) {
  const failed = left.error ?? right.error;
  if (failed) return <p role="alert">{describeProblem(failed).message}</p>;
  if (left.data === undefined || right.data === undefined) {
    return <p role="status">Loading both records…</p>;
  }
  const sides = [
    { side: pair.a, data: left.data },
    { side: pair.b, data: right.data },
  ];
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className="w-full min-w-[32rem] border-collapse text-left text-sm">
        <caption className="sr-only">
          {pair.a.name} and {pair.b.name} side by side
        </caption>
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className="py-1.5 pr-3 font-medium text-ink-muted">
              Field
            </th>
            {sides.map(({ side, data }) => (
              <th key={side.id} scope="col" className="py-1.5 pr-3 font-medium">
                <span className="block wrap-anywhere">{data.name}</span>
                <span className="block font-normal text-ink-muted">
                  {side.displayId} ·{' '}
                  {[...new Set(data.records.map(({ sourceLabel }) => sourceLabel))].join(' + ')}
                </span>
                <TextLink href={`/prospects/${side.id}`} className="font-normal">
                  View full record
                </TextLink>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {FIELDS.map(([label, key]) => {
            const [one = [], two = []] = sides.map(({ data }) => valuesOf(data.records, key));
            const bothSet = one.length > 0 && two.length > 0;
            const same = bothSet && one.some((value) => two.includes(value));
            const state = !bothSet ? 'missing' : same ? 'same' : 'different';
            return (
              <tr
                key={key}
                data-state={state}
                className="border-b border-line-soft last:border-b-0"
              >
                <th scope="row" className="py-1.5 pr-3 font-medium text-ink-muted">
                  {label}
                </th>
                {[one, two].map((values, index) => (
                  <td
                    key={index}
                    className={cn(
                      'py-1.5 pr-3 wrap-anywhere',
                      state === 'same' && 'bg-accent-tint text-accent-ink',
                      state === 'different' && 'bg-warning-tint text-warning-ink',
                    )}
                  >
                    {values.length === 0 ? '—' : values.join(', ')}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-2 text-sm text-ink-muted">
        Green: the same on both. Amber: different. A different NPI or ORCID means two people, so
        keep them apart.
      </p>
    </div>
  );
}
