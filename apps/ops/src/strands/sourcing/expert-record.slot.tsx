import { Card, TextLink } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { usePrivateApi } from '../../router';
import { at, UUID } from './sourcing-ui';

/** On the ops expert record: where this expert was sourced and which outreach converted them. */
export default function SourcedVia({ params }: PageProps) {
  const expertId = params.expertId ?? '';
  const scope = usePrivateApi();
  const sourcing = useQuery({
    ...scope.query(['sourcing', 'expert', expertId], (rpc, signal) =>
      rpc.outreach.expertSourcing.query({ expertId }, { signal }),
    ),
    enabled: UUID.test(expertId),
  });
  if (!sourcing.data) return null;
  const data = sourcing.data;
  return (
    <Card className="flex flex-col gap-2">
      <h2 className="font-heading text-xl">Sourcing</h2>
      <dl className="grid gap-1 sm:grid-cols-[12rem_1fr]">
        <dt>Sourced via</dt>
        <dd>{data.sources.join(' + ')}</dd>
        <dt>Prospect ID</dt>
        <dd>
          <TextLink href={`/prospects/${data.prospectId}`}>{data.displayId}</TextLink>
          {data.mergedIds > 0 && ` (${data.mergedIds + 1} IDs merged)`}
        </dd>
        <dt>First seen</dt>
        <dd>{at(data.firstSeenAt)}</dd>
        <dt>Converted by</dt>
        <dd>
          {data.convertedVia ? `Outreach: ${data.convertedVia}` : 'Signed up with a matching email'}
        </dd>
      </dl>
    </Card>
  );
}
