import { Button, DropdownMenu, formatDateTime } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { usePrivateApi } from '../../router';

const extraTimeKey = ['assessments', 'extraTime', 'requests'] as const;

/**
 * The ops header alert for extra-time requests (compliance C8). An expert asked from a quiz Start
 * page; each item opens their record. Deciding is not built yet, so ops sets the time up with the
 * expert directly. Shows nothing when there are none, or when the list can't be read.
 */
export default function ExtraTimeAlert() {
  const { query } = usePrivateApi();
  const requests = useQuery({
    ...query(extraTimeKey, (api, signal) =>
      api.assessments.extraTime.requests.query(undefined, { signal }),
    ),
    refetchInterval: 60_000,
  });
  const rows = requests.data ?? [];
  if (rows.length === 0) return null;
  const label = `${rows.length} extra-time ${rows.length === 1 ? 'request' : 'requests'}`;
  return (
    <DropdownMenu
      heading={
        <span className="block max-w-72">
          Experts asked for extra time on a quiz. Set it up with them before they start.
        </span>
      }
      items={rows.map((row) => ({
        label: `${row.expertName}: ${row.assessmentTitle}, ${formatDateTime(row.requestedAt, { timeZone: 'UTC' })}`,
        href: `/experts/${row.expertId}`,
      }))}
      trigger={
        <Button size="sm" variant="secondary" aria-label={`${label} waiting`}>
          {label}
        </Button>
      }
    />
  );
}
