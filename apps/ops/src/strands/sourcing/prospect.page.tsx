import {
  ActionRow,
  Badge,
  Button,
  ButtonLink,
  Card,
  EmptyState,
  ErrorState,
  TextLink,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { at, ProspectStatus, RULE_LABELS, UUID } from './sourcing-ui';

export default function ProspectPage({ params }: PageProps) {
  const prospectId = params.prospectId ?? '';
  if (!UUID.test(prospectId)) return <EmptyState title="Prospect not found." />;
  return <Prospect prospectId={prospectId} />;
}

function Prospect({ prospectId }: { prospectId: string }) {
  const scope = usePrivateApi();
  const view = useQuery(
    scope.query(['sourcing', 'prospect', prospectId], (rpc, signal) =>
      rpc.outreach.prospect.query({ prospectId }, { signal }),
    ),
  );
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  if (view.data === undefined) {
    return view.isError ? (
      <ErrorState message={describeProblem(view.error).message} onRetry={() => view.refetch()} />
    ) : (
      <p role="status">Loading prospect…</p>
    );
  }
  const data = view.data;
  const sources = [...new Set(data.records.map(({ sourceLabel }) => sourceLabel))];
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {message && <p role="status">{message}</p>}
      {data.redirected && (
        <p role="status">This ID was merged. You are looking at the person it now belongs to.</p>
      )}
      <Card className="flex flex-col gap-2 wrap-anywhere">
        <h2 className="font-heading text-2xl">{data.name}</h2>
        <p>{data.headline ?? 'No headline'}</p>
        <p className="flex flex-wrap gap-2">
          <code>{data.displayId}</code> <ProspectStatus status={data.status} />
          {data.erased && <Badge tone="danger">Erased</Badge>}
        </p>
        <dl className="grid gap-1 sm:grid-cols-[12rem_1fr]">
          <dt>Primary email</dt>
          <dd>{data.email ?? 'None'}</dd>
          <dt>Fields</dt>
          <dd>{data.domains.join(', ') || 'None'}</dd>
          <dt>First seen</dt>
          <dd>{at(data.firstSeenAt)}</dd>
          <dt>Sourced via</dt>
          <dd>{sources.join(' + ') || 'None'}</dd>
          <dt>All IDs</dt>
          <dd>
            {data.ids
              .map(({ displayId, survivor }) => (survivor ? `${displayId} (kept)` : displayId))
              .join(', ')}
          </dd>
          <dt>Expert account</dt>
          <dd>
            {data.expertUserId === null ? (
              'Not signed up'
            ) : (
              <ButtonLink size="sm" href={`/experts/${data.expertUserId}`}>
                Open expert record
              </ButtonLink>
            )}
          </dd>
        </dl>
      </Card>

      <Card className="flex flex-col gap-2 overflow-x-auto">
        <h2 className="font-heading text-xl">Source records</h2>
        <table className="min-w-full text-left text-sm">
          <thead>
            <tr>
              <th scope="col">Field</th>
              {data.records.map((record) => (
                <th key={record.id} scope="col">
                  {record.sourceLabel}
                  <br />
                  <span className="font-normal text-ink-muted">
                    from {record.originalDisplayId}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(
              [
                ['Name', 'fullName'],
                ['Email', 'email'],
                ['LinkedIn', 'linkedin'],
                ['NPI', 'npi'],
                ['ORCID', 'orcid'],
                ['Phone', 'phone'],
                ['Employer', 'employer'],
                ['Title', 'title'],
              ] as const
            ).map(([label, key]) => (
              <tr key={key}>
                <th scope="row">{label}</th>
                {data.records.map((record) => (
                  <td key={record.id}>{record[key] ?? '—'}</td>
                ))}
              </tr>
            ))}
            <tr>
              <th scope="row">Added</th>
              {data.records.map((record) => (
                <td key={record.id}>{at(record.createdAt)}</td>
              ))}
            </tr>
          </tbody>
        </table>
      </Card>

      <Card className="flex flex-col gap-2">
        <h2 className="font-heading text-xl">Merge history</h2>
        {data.merges.length === 0 ? (
          <p>No merges.</p>
        ) : (
          <ul>
            {data.merges.map((merge) => (
              <li key={merge.id}>
                {merge.fromDisplayId} merged into {merge.toDisplayId}:{' '}
                {RULE_LABELS[merge.rule] ?? merge.rule} (score {merge.score.toFixed(2)}) by{' '}
                {merge.by} on {at(merge.at)}
              </li>
            ))}
          </ul>
        )}
        {data.reviewPairs.length > 0 && (
          <>
            <h3 className="font-heading text-lg">Possible duplicates</h3>
            <ul>
              {data.reviewPairs.map((pair) => (
                <li key={pair.id}>
                  <TextLink href={`/prospects/${pair.otherId}`}>{pair.otherName}</TextLink> (
                  {pair.otherDisplayId}), score {pair.score.toFixed(2)}.{' '}
                  <TextLink href="/sourcing?tab=duplicates">Compare and decide</TextLink>.
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>

      <Card className="flex flex-col gap-2">
        <h2 className="font-heading text-xl">Outreach</h2>
        {data.enrollments.length === 0 ? (
          <p>Not contacted.</p>
        ) : (
          <ul>
            {data.enrollments.map((enrollment) => (
              <li key={enrollment.id}>
                {enrollment.campaign} ({enrollment.template}):{' '}
                {enrollment.state.replaceAll('_', ' ')}
                {enrollment.sendOutcome === 'unknown' &&
                  ' — send outcome unknown, check before resending'}
                {enrollment.stopReason && ` (${enrollment.stopReason.replaceAll('_', ' ')})`}
                {enrollment.sentAt && `, sent ${at(enrollment.sentAt)}`}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {!data.erased && (
        <Card className="flex flex-col gap-2">
          <h2 className="font-heading text-xl">Erase this prospect</h2>
          <p>
            Clears the name, contact details and list rows from every record. The IDs and merge
            history stay, and the email goes on the suppression list as a hash.
          </p>
          <ActionRow>
            {!confirming ? (
              <Button variant="danger" onClick={() => setConfirming(true)}>
                Erase prospect
              </Button>
            ) : (
              <>
                <Button
                  variant="danger"
                  onClick={async () => {
                    try {
                      await scope.rpc.outreach.eraseProspect.mutate({ prospectId: data.id });
                      setMessage('Erased.');
                      setConfirming(false);
                      await view.refetch();
                    } catch (error) {
                      setMessage(describeProblem(error).message);
                    }
                  }}
                >
                  Confirm: erase
                </Button>
                <Button onClick={() => setConfirming(false)}>Cancel</Button>
              </>
            )}
          </ActionRow>
        </Card>
      )}
    </div>
  );
}
