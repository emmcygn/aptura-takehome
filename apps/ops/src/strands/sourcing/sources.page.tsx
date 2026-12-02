import {
  ActionRow,
  Badge,
  Button,
  Card,
  cursorBarProps,
  cursorTableProps,
  DataTable,
  FilterChips,
  LoadMoreBar,
  TableToolbar,
  useCursorQuery,
  useTableParams,
  ErrorState,
  Field,
  Select,
  TextLink,
  Textarea,
} from '@aptura/ui';
import type { BadgeTone } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';
import { useUrlParams } from '../../url-params';
import { PartnerKeys } from './partner-keys';
import { at } from './sourcing-ui';

/*
 * The intake gateway's ops page: every source's status and counts, a test
 * send per adapter, the quarantine with machine-readable reasons, and replay.
 * Held payloads are personal data: shown to ops only, cleared on erasure.
 */

type Reason = { code: string; path: string };
type IntakeApi = ApiScope['rpc']['outreach']['intake'];
type QuarantineItem = Awaited<ReturnType<IntakeApi['quarantine']['query']>>['items'][number];
type RecentItem = Awaited<ReturnType<IntakeApi['recent']['query']>>['items'][number];
type IntakeSource = QuarantineItem['source'];

/** The intake sources (`INTAKE_SOURCES` in the database package). */
const INTAKE_SOURCE_NAMES: readonly IntakeSource[] = [
  'csv',
  'agent_batch',
  'webhook',
  'referral_form',
  'linkedin_export',
];

/** A source name from the URL, if it is one the API knows. */
function intakeSource(value: string | undefined): IntakeSource | undefined {
  return INTAKE_SOURCE_NAMES.find((name) => name === value);
}
type Outcome = {
  sourceRecordId: string;
  status: string;
  intakeRecordId: string | null;
  reasons: Reason[];
};

const STATUS_TONE: Record<string, BadgeTone> = {
  active: 'success',
  idle: 'neutral',
  waiting: 'neutral',
  needs_attention: 'warning',
  queued: 'info',
  imported: 'success',
  quarantined: 'warning',
  rejected: 'danger',
  duplicate: 'neutral',
};

/** UUIDv7 IDs start with the time, so the random tail tells records apart. */
const shortId = (id: string | null) => (id === null ? '—' : id.slice(-8));
const label = (value: string) => value.replaceAll('_', ' ');

function Reasons({ reasons }: { reasons: readonly Reason[] }) {
  if (reasons.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1" aria-label="Reasons">
      {reasons.map((reason) => (
        <li key={`${reason.code}@${reason.path}`}>
          <Badge tone="warning">
            {reason.code} at {reason.path}
          </Badge>
        </li>
      ))}
    </ul>
  );
}

export default function SourcesPage() {
  const scope = usePrivateApi();
  const sources = useQuery(
    scope.query(['intake', 'sources'], (rpc, signal) =>
      rpc.outreach.intake.sources.query(undefined, { signal }),
    ),
  );
  const url = useUrlParams();
  const quarantineParams = useTableParams(url, { filters: ['source'], prefix: 'quarantine' });
  const recentParams = useTableParams(url, { filters: ['source'], prefix: 'recent' });
  const quarantineSource = intakeSource(quarantineParams.filters.source);
  const recentSource = intakeSource(recentParams.filters.source);
  const quarantine = useCursorQuery<QuarantineItem>({
    key: ['intake', 'quarantine', quarantineSource ?? null],
    owner: scope,
    getId: (item) => item.id,
    fetchPage: (cursor, signal) =>
      scope.rpc.outreach.intake.quarantine.query(
        { cursor, ...(quarantineSource === undefined ? {} : { source: quarantineSource }) },
        { signal },
      ),
  });
  const recent = useCursorQuery<RecentItem>({
    key: ['intake', 'recent', recentSource ?? null],
    owner: scope,
    getId: (item) => item.id,
    fetchPage: (cursor, signal) =>
      scope.rpc.outreach.intake.recent.query(
        { cursor, ...(recentSource === undefined ? {} : { source: recentSource }) },
        { signal },
      ),
  });
  const sourceChips = (sources.data ?? []).map((item) => ({
    value: item.source,
    label: label(item.source),
  }));
  const [source, setSource] = useState('webhook');
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const [requestReasons, setRequestReasons] = useState<Reason[]>([]);
  const [fixes, setFixes] = useState<Record<string, string>>({});

  const selected = sources.data?.find((item) => item.source === source);
  const payload = text ?? selected?.samples.valid ?? '';
  // A refresh while one is in flight joins it rather than cancelling it.
  const refresh = () => {
    const keep = { cancelRefetch: false };
    quarantine.reload();
    recent.reload();
    return sources.refetch(keep);
  };

  async function act(name: string, work: () => Promise<string>) {
    setBusy(name);
    setMessage(null);
    try {
      setMessage(await work());
      await refresh();
    } catch (error) {
      setMessage(describeProblem(error).message);
    } finally {
      setBusy(null);
    }
  }

  function testSend() {
    void act('send', async () => {
      const result = await scope.rpc.outreach.intake.testSend.mutate({
        source: source as 'webhook',
        text: payload,
      });
      if (!result.ok) {
        setOutcomes([]);
        setRequestReasons(result.reasons);
        return 'The request was refused. Nothing was saved.';
      }
      setRequestReasons([]);
      setOutcomes(result.results);
      const summary = Object.entries(result.summary)
        .map(([status, count]) => `${count} ${label(status)}`)
        .join(', ');
      return `Sent: ${summary}.`;
    });
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {message && <p role="status">{message}</p>}
      <Card className="flex flex-col gap-3">
        <h2 className="font-heading text-xl">Intake gateway</h2>
        <p>
          Every source sends one envelope per person. The source&apos;s adapter maps it to one typed
          candidate, the gate checks it strictly, and the worker adds it to{' '}
          <TextLink href="/prospects">Prospects</TextLink>, where the dedup job merges or queues it
          for review. Invalid records wait in the quarantine below with fixed reason codes until
          they are fixed and replayed.
        </p>
        <div>
          <Button onClick={() => void refresh()}>Refresh</Button>
        </div>
      </Card>

      <DataTable
        label="Intake sources"
        rows={sources.data ?? []}
        status={sources.isError ? 'error' : sources.isPending ? 'loading' : 'ready'}
        error={{
          message: describeProblem(sources.error).message,
          onRetry: () => sources.refetch(),
        }}
        empty={{ title: 'No sources.' }}
        getRowId={(row) => row.source}
        getRowLabel={(row) => row.label}
        columns={[
          { id: 'label', header: 'Source', cell: (row) => row.label },
          {
            id: 'status',
            header: 'Status',
            cell: (row) => (
              <Badge tone={STATUS_TONE[row.status] ?? 'neutral'}>{label(row.status)}</Badge>
            ),
          },
          {
            id: 'received',
            header: 'Received',
            align: 'right',
            cell: (row) => row.counts.received,
          },
          {
            id: 'accepted',
            header: 'Accepted',
            align: 'right',
            cell: (row) => row.counts.accepted,
          },
          { id: 'merged', header: 'Merged', align: 'right', cell: (row) => row.counts.merged },
          {
            id: 'quarantined',
            header: 'Quarantined',
            align: 'right',
            cell: (row) => row.counts.quarantined,
          },
          {
            id: 'rejected',
            header: 'Rejected',
            align: 'right',
            cell: (row) => row.counts.rejected,
          },
          {
            id: 'rules',
            header: 'Rules',
            cell: (row) =>
              `${row.unknownFields} unknown fields · ${row.rateLimit.limit}/${row.rateLimit.windowSeconds}s · partner keys`,
          },
          {
            id: 'last',
            header: 'Last received',
            cell: (row) => (row.lastReceivedAt ? at(String(row.lastReceivedAt)) : '—'),
          },
        ]}
      />

      <PartnerKeys sources={sources.data ?? []} />

      <Card className="flex flex-col gap-3">
        <h2 className="font-heading text-xl">Test send</h2>
        <p>
          Send a made-up payload through the real path: rate limit, adapter and gate. Your ops
          session stands in for a partner key. {selected?.description}
        </p>
        <Field label="Source">
          <Select
            value={source}
            onChange={(event) => {
              setSource(event.target.value);
              setText(null);
              setOutcomes([]);
              setRequestReasons([]);
            }}
            options={(sources.data ?? []).map((item) => ({
              value: item.source,
              label: item.label,
            }))}
          />
        </Field>
        <ActionRow>
          <Button size="sm" onClick={() => setText(selected?.samples.valid ?? '')}>
            Load valid sample
          </Button>
          <Button size="sm" onClick={() => setText(selected?.samples.invalid ?? '')}>
            Load invalid sample
          </Button>
        </ActionRow>
        <Field label={selected?.format === 'csv' ? 'CSV text' : 'Payload (JSON)'}>
          <Textarea
            rows={12}
            value={payload}
            onChange={(event) => setText(event.target.value)}
            spellCheck={false}
          />
        </Field>
        <div>
          <Button variant="primary" loading={busy === 'send'} onClick={testSend}>
            Send test
          </Button>
        </div>
        <Reasons reasons={requestReasons} />
        {outcomes.length > 0 && (
          <ul className="flex flex-col gap-2" aria-label="Test send results">
            {outcomes.map((outcome) => (
              <li key={outcome.sourceRecordId} className="flex flex-col gap-1">
                <span>
                  Record {shortId(outcome.intakeRecordId)}:{' '}
                  <Badge tone={STATUS_TONE[outcome.status] ?? 'neutral'}>
                    {label(outcome.status)}
                  </Badge>
                </span>
                <Reasons reasons={outcome.reasons} />
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="font-heading text-xl">Quarantine</h2>
        <FilterChips
          label="Quarantine source"
          options={sourceChips}
          value={quarantineSource}
          onChange={(value) => quarantineParams.setFilter('source', value)}
        />
        {quarantine.status === 'error' && (
          <ErrorState
            message={describeProblem(quarantine.error).message}
            onRetry={quarantine.reload}
          />
        )}
        {quarantine.status === 'ready' && quarantine.items.length === 0 && (
          <p>Nothing in quarantine.</p>
        )}
        <ul className="flex flex-col gap-4">
          {quarantine.items.map((item) => (
            <li key={item.id} className="flex flex-col gap-2 border-b border-line pb-4">
              <p>
                Record {shortId(item.id)} from {label(item.source)}, last received{' '}
                {at(String(item.lastReceivedAt))}
                {item.replayCount > 0 ? `, replayed ${item.replayCount} times` : ''}
              </p>
              <Reasons reasons={item.reasons} />
              <Field label={`Fix record ${shortId(item.id)}`}>
                <Textarea
                  rows={8}
                  spellCheck={false}
                  value={fixes[item.id] ?? item.heldPayload}
                  onChange={(event) => setFixes({ ...fixes, [item.id]: event.target.value })}
                />
              </Field>
              <div>
                <Button
                  size="sm"
                  loading={busy === item.id}
                  onClick={() =>
                    act(item.id, async () => {
                      const fix = fixes[item.id];
                      const result = await scope.rpc.outreach.intake.replay.mutate({
                        intakeRecordId: item.id,
                        ...(fix === undefined ? {} : { payload: fix }),
                      });
                      if (result.status === 'queued') {
                        setFixes((current) =>
                          Object.fromEntries(
                            Object.entries(current).filter(([key]) => key !== item.id),
                          ),
                        );
                      }
                      return result.status === 'queued'
                        ? `Record ${shortId(item.id)} replayed and accepted.`
                        : result.status === 'not_quarantined'
                          ? 'This record is no longer in quarantine.'
                          : `Record ${shortId(item.id)} is still invalid: ${result.reasons.map((r) => `${r.code} at ${r.path}`).join(', ')}.`;
                    })
                  }
                >
                  Replay record {shortId(item.id)}
                </Button>
              </div>
            </li>
          ))}
        </ul>
        {quarantine.items.length > 0 && (
          <LoadMoreBar
            {...cursorBarProps(
              quarantine,
              'More quarantined records',
              (error) => describeProblem(error).message,
            )}
          />
        )}
      </Card>

      <TableToolbar
        filters={
          <FilterChips
            label="Recent intake source"
            options={sourceChips}
            value={recentSource}
            onChange={(value) => recentParams.setFilter('source', value)}
          />
        }
      />
      <DataTable
        label="Recent intake"
        {...cursorTableProps(recent, (error) => describeProblem(error).message)}
        empty={{ title: 'Nothing received yet.' }}
        getRowId={(row) => row.id}
        getRowLabel={(row) => `Record ${shortId(row.id)}`}
        columns={[
          { id: 'record', header: 'Record', cell: (row) => shortId(row.id) },
          { id: 'source', header: 'Source', cell: (row) => label(row.source) },
          {
            id: 'status',
            header: 'Status',
            cell: (row) => (
              <span className="flex flex-wrap gap-1">
                <Badge tone={STATUS_TONE[row.status] ?? 'neutral'}>{label(row.status)}</Badge>
                {row.merged && <Badge tone="success">Merged</Badge>}
              </span>
            ),
          },
          {
            id: 'person',
            header: 'Person',
            cell: (row) =>
              row.person ? (
                <TextLink href={`/prospects/${row.person.id}`}>{row.person.displayId}</TextLink>
              ) : (
                '—'
              ),
          },
          { id: 'fields', header: 'Fields', cell: (row) => row.fields.join(', ') || '—' },
          { id: 'at', header: 'Received', cell: (row) => at(String(row.lastReceivedAt)) },
        ]}
      />
    </div>
  );
}
