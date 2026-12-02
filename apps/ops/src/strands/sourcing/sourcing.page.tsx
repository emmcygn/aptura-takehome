import {
  Button,
  Card,
  DataTable,
  ErrorState,
  Field,
  Input,
  Tabs,
  TextLink,
  Textarea,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { describeProblem } from '../../problems';
import { ProviderNotice } from '../../provider-modes';
import { usePrivateApi } from '../../router';
import { DuplicatePair } from './duplicate-pair';
import { at } from './sourcing-ui';

const SAMPLE_CSV = [
  'name,email,linkedin,npi,employer,title,domains',
  'Dr. Rosalind Example,rosalind.example@example.com,,1555009901,Riverside Oncology Institute,Medical oncologist,oncology;clinical trials',
].join('\n');

type Tab = 'overview' | 'duplicates';

/** `?tab=duplicates` opens the duplicates tab, so other pages can link straight to it. */
export function sourcingTab(search: string): Tab {
  return new URLSearchParams(search).get('tab') === 'duplicates' ? 'duplicates' : 'overview';
}

export default function SourcingPage() {
  const scope = usePrivateApi();
  const search = useLocation({ select: (location) => location.searchStr });
  const navigate = useNavigate();
  const tab = sourcingTab(search);
  const sources = useQuery(
    scope.query(['sourcing', 'sources'], (rpc, signal) =>
      rpc.outreach.sources.query(undefined, { signal }),
    ),
  );
  const pairs = useQuery(
    scope.query(['sourcing', 'review'], (rpc, signal) =>
      rpc.outreach.reviewPairs.query(undefined, { signal }),
    ),
  );
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [csvErrors, setCsvErrors] = useState<{ line: number; message: string }[]>([]);

  async function act(name: string, work: () => Promise<string>) {
    setBusy(name);
    setMessage(null);
    try {
      setMessage(await work());
      await Promise.all([sources.refetch(), pairs.refetch()]);
    } catch (error) {
      setMessage(describeProblem(error).message);
    } finally {
      setBusy(null);
    }
  }

  function importCsv(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const label = String(data.get('label') ?? '').trim();
    const csv = String(data.get('csv') ?? '');
    void act('csv', async () => {
      const result = await scope.rpc.outreach.importCsv.mutate({ label, csv });
      if (!result.ok) {
        setCsvErrors(result.errors);
        return 'The CSV was not imported. Fix the lines listed below.';
      }
      setCsvErrors([]);
      return `Imported ${result.created} new rows (${result.skipped} already there). The dedup job is running.`;
    });
  }

  const dedup = sources.data?.dedup;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {message && <p role="status">{message}</p>}
      <Tabs
        label="Sourcing"
        value={tab}
        onValueChange={(next) =>
          void navigate({ to: '/sourcing', search: next === 'overview' ? {} : { tab: next } })
        }
        items={[
          {
            value: 'overview',
            label: 'Overview',
            content: (
              <div className="flex min-w-0 flex-col gap-4">
                <Card className="flex flex-col gap-3">
                  <h2 className="font-heading text-xl">Identity resolution</h2>
                  <p>
                    Every sourced person gets a stable prospect ID. The dedup job merges exact
                    matches (email, LinkedIn, NPI, ORCID, phone) and fuzzy scores of 0.92 or more,
                    and queues 0.75–0.92 for review. A different NPI or ORCID always keeps two
                    people apart.
                  </p>
                  {dedup && (
                    <dl className="grid gap-1 sm:grid-cols-[14rem_1fr]">
                      <dt>Automatic merges</dt>
                      <dd>{dedup.autoMerges}</dd>
                      <dt>Ops merges</dt>
                      <dd>{dedup.manualMerges}</dd>
                      <dt>Waiting for review</dt>
                      <dd>{dedup.openReview}</dd>
                      <dt>Not yet checked</dt>
                      <dd>{dedup.unchecked}</dd>
                    </dl>
                  )}
                  <ProviderNotice
                    kind="sourcing"
                    lead="Practice provider: the sourcing agent is a stub."
                  >
                    It adds made-up rows and does not search the web. In production, an agent
                    searches public sources and pushes leads through intake.
                  </ProviderNotice>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="primary"
                      loading={busy === 'agent'}
                      onClick={() =>
                        act('agent', async () => {
                          const result = await scope.rpc.outreach.runAgent.mutate();
                          return `The sourcing agent (stub) added ${result.created} rows. The dedup job is running.`;
                        })
                      }
                    >
                      Run sourcing agent (stub)
                    </Button>
                    <Button
                      loading={busy === 'dedup'}
                      onClick={() =>
                        act('dedup', async () => {
                          await scope.rpc.outreach.runDedup.mutate();
                          return 'The dedup job is checking everyone again.';
                        })
                      }
                    >
                      Run dedup now
                    </Button>
                    <Button onClick={() => void Promise.all([sources.refetch(), pairs.refetch()])}>
                      Refresh
                    </Button>
                  </div>
                </Card>

                <DataTable
                  label="Sources"
                  rows={sources.data?.sources ?? []}
                  status={sources.isError ? 'error' : sources.isPending ? 'loading' : 'ready'}
                  error={{
                    message: describeProblem(sources.error).message,
                    onRetry: () => sources.refetch(),
                  }}
                  empty={{ title: 'No sources yet.' }}
                  getRowId={(row) => row.id}
                  getRowLabel={(row) => row.label}
                  columns={[
                    { id: 'label', header: 'Source', cell: (row) => row.label },
                    { id: 'kind', header: 'Kind', cell: (row) => row.kind.replaceAll('_', ' ') },
                    { id: 'records', header: 'Rows', align: 'right', cell: (row) => row.records },
                    { id: 'at', header: 'Added', cell: (row) => at(row.createdAt) },
                  ]}
                />

                <Card className="flex flex-col gap-2">
                  <h2 className="font-heading text-xl">Sending leads in</h2>
                  <p>
                    Agents, partner agencies and forms send leads through the intake gateway: a
                    signed API that checks every row against one schema and quarantines the ones
                    that fail, so nothing reaches dedup unchecked. Keys, the schema, a test send and
                    the quarantine are on <TextLink href="/sources">Sources</TextLink>.
                  </p>
                </Card>
                <Card>
                  <form className="flex flex-col gap-3" onSubmit={importCsv}>
                    <h2 className="font-heading text-xl">Import a CSV</h2>
                    <p>
                      Columns: name (required), email, linkedin, npi, orcid, phone, employer, title,
                      domains (separate with semicolons). Up to 200 rows. Use made-up data only.
                    </p>
                    <Field label="Source name" required>
                      <Input name="label" defaultValue="CSV import" maxLength={200} />
                    </Field>
                    <Field label="CSV rows" required>
                      <Textarea name="csv" rows={6} defaultValue={SAMPLE_CSV} />
                    </Field>
                    {csvErrors.length > 0 && (
                      <ul role="alert" className="text-danger">
                        {csvErrors.map((error) => (
                          <li key={`${error.line}:${error.message}`}>
                            Line {error.line}: {error.message}
                          </li>
                        ))}
                      </ul>
                    )}
                    <div>
                      <Button type="submit" variant="primary" loading={busy === 'csv'}>
                        Import rows
                      </Button>
                    </div>
                  </form>
                </Card>
              </div>
            ),
          },
          {
            value: 'duplicates',
            label: 'Possible duplicates',
            ...(pairs.data === undefined ? {} : { count: pairs.data.length }),
            content: (
              <Card className="flex flex-col gap-3">
                <h2 className="font-heading text-xl">Possible duplicates</h2>
                {pairs.isError && <ErrorState message={describeProblem(pairs.error).message} />}
                {pairs.data?.length === 0 && <p>Nothing waiting for review.</p>}
                <p className="text-ink-muted">
                  Open a pair to see both people side by side, then merge or keep them apart here.
                </p>
                <ul className="flex flex-col gap-3">
                  {(pairs.data ?? []).map((pair) => (
                    <DuplicatePair
                      key={pair.id}
                      pair={pair}
                      busy={busy === pair.id}
                      onDecide={(decision) =>
                        act(pair.id, async () => {
                          const result = await scope.rpc.outreach.decideReview.mutate({
                            pairId: pair.id,
                            decision,
                          });
                          if (decision === 'dismiss') return 'Kept apart.';
                          return result.status === 'merged' ? 'Merged.' : 'Nothing changed.';
                        })
                      }
                    />
                  ))}
                </ul>
              </Card>
            ),
          },
        ]}
      />
    </div>
  );
}
