import {
  Badge,
  Button,
  Card,
  DataTable,
  ErrorState,
  Field,
  Input,
  TextLink,
  Textarea,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { at } from './sourcing-ui';

const SAMPLE_CSV = [
  'name,email,linkedin,npi,employer,title,domains',
  'Dr. Rosalind Example,rosalind.example@example.com,,1555009901,Riverside Oncology Institute,Medical oncologist,oncology;clinical trials',
].join('\n');

export default function SourcingPage() {
  const scope = usePrivateApi();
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
      <Card className="flex flex-col gap-3">
        <h2 className="font-heading text-xl">Identity resolution</h2>
        <p>
          Every sourced person gets a stable prospect ID. The dedup job merges exact matches (email,
          LinkedIn, NPI, ORCID, phone) and fuzzy scores of 0.92 or more, and queues 0.75–0.92 for
          review. A different NPI or ORCID always keeps two people apart.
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

      <Card className="flex flex-col gap-3">
        <h2 className="font-heading text-xl">Possible duplicates</h2>
        {pairs.isError && <ErrorState message={describeProblem(pairs.error).message} />}
        {pairs.data?.length === 0 && <p>Nothing waiting for review.</p>}
        <ul className="flex flex-col gap-3">
          {(pairs.data ?? []).map((pair) => (
            <li key={pair.id} className="flex flex-col gap-2 border-b border-line pb-3">
              <p>
                <TextLink href={`/prospects/${pair.a.id}`}>{pair.a.name}</TextLink> (
                {pair.a.headline ?? 'no headline'}) and{' '}
                <TextLink href={`/prospects/${pair.b.id}`}>{pair.b.name}</TextLink> (
                {pair.b.headline ?? 'no headline'}){' '}
                <Badge tone="warning">Score {pair.score.toFixed(2)}</Badge>
              </p>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  loading={busy === pair.id}
                  onClick={() =>
                    act(pair.id, async () => {
                      const result = await scope.rpc.outreach.decideReview.mutate({
                        pairId: pair.id,
                        decision: 'merge',
                      });
                      return result.status === 'merged' ? 'Merged.' : 'Nothing changed.';
                    })
                  }
                >
                  Merge these two
                </Button>
                <Button
                  size="sm"
                  onClick={() =>
                    act(pair.id, async () => {
                      await scope.rpc.outreach.decideReview.mutate({
                        pairId: pair.id,
                        decision: 'dismiss',
                      });
                      return 'Kept apart.';
                    })
                  }
                >
                  Keep apart
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <Card>
        <form className="flex flex-col gap-3" onSubmit={importCsv}>
          <h2 className="font-heading text-xl">Import a CSV</h2>
          <p>
            Columns: name (required), email, linkedin, npi, orcid, phone, employer, title, domains
            (separate with semicolons). Up to 200 rows. Use made-up data only.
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
  );
}
