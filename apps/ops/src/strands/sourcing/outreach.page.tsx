import { Button, Card, Checkbox, DataTable, Field, Input } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { at, SourceChips } from './sourcing-ui';

const OUTCOMES: Record<string, string> = {
  queued: 'Queued to send',
  already_enrolled: 'Already in this campaign',
  suppressed: 'Unsubscribed or suppressed',
  converted: 'Already an expert',
  do_not_contact: 'Do not contact',
  no_email: 'No email address',
  erased: 'Erased',
  not_found: 'Not found',
};

export default function OutreachPage() {
  const scope = usePrivateApi();
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [campaign, setCampaign] = useState('Oncology experts Q4');
  const [results, setResults] = useState<{ name: string; outcome: string }[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const candidates = useQuery(
    scope.query(['sourcing', 'outreach-candidates', applied], (rpc, signal) =>
      rpc.outreach.prospects.query(
        { status: 'new', limit: 50, ...(applied ? { search: applied } : {}) },
        { signal },
      ),
    ),
  );
  const previewFor = selected[0];
  const preview = useQuery(
    scope.query(['sourcing', 'preview', previewFor ?? ''], (rpc, signal) =>
      rpc.outreach.preview.query(
        { templateKey: 'outreach.first_touch', ...(previewFor ? { prospectId: previewFor } : {}) },
        { signal },
      ),
    ),
  );
  const enrollments = useQuery(
    scope.query(['sourcing', 'enrollments'], (rpc, signal) =>
      rpc.outreach.enrollments.query(undefined, { signal }),
    ),
  );
  const names = new Map((candidates.data?.items ?? []).map((row) => [row.id, row.name]));

  async function send() {
    setSending(true);
    setProblem(null);
    try {
      const response = await scope.rpc.outreach.send.mutate({
        prospectIds: selected,
        templateKey: 'outreach.first_touch',
        campaign,
      });
      setResults(
        response.results.map(({ prospectId, outcome }) => ({
          name: names.get(prospectId) ?? prospectId,
          outcome,
        })),
      );
      setSelected([]);
      await Promise.all([candidates.refetch(), enrollments.refetch()]);
    } catch (error) {
      setProblem(describeProblem(error).message);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p>
        Outreach goes to people, not list rows: one email per person per campaign. Locally it lands
        in Mailpit, never in a real inbox.
      </p>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="flex flex-col gap-3">
          <h2 className="font-heading text-xl">1. Pick people</h2>
          <form
            className="flex items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setApplied(search.trim());
            }}
          >
            <Field label="Search new prospects">
              <Input value={search} onChange={(event) => setSearch(event.target.value)} />
            </Field>
            <Button type="submit">Search</Button>
          </form>
          {candidates.isError && <p role="alert">{describeProblem(candidates.error).message}</p>}
          <ul className="flex max-h-96 flex-col gap-2 overflow-y-auto">
            {(candidates.data?.items ?? []).map((row) => (
              <li key={row.id}>
                <Checkbox
                  label={`${row.name} (${row.displayId})`}
                  hint={<SourceChips sources={row.sources} />}
                  checked={selected.includes(row.id)}
                  onCheckedChange={(checked) =>
                    setSelected((current) =>
                      checked
                        ? [...current, row.id].slice(0, 50)
                        : current.filter((id) => id !== row.id),
                    )
                  }
                />
              </li>
            ))}
          </ul>
        </Card>
        <Card className="flex flex-col gap-3">
          <h2 className="font-heading text-xl">2. Preview and send</h2>
          <Field label="Campaign">
            <Input
              value={campaign}
              maxLength={100}
              onChange={(event) => setCampaign(event.target.value)}
            />
          </Field>
          {preview.data && (
            <div className="flex flex-col gap-1">
              <p>
                <strong>Template:</strong> {preview.data.key} v{preview.data.version}
              </p>
              <p>
                <strong>To:</strong> {preview.data.to}
              </p>
              <p>
                <strong>Subject:</strong> {preview.data.subject}
              </p>
              <pre className="whitespace-pre-wrap rounded-sm border border-line p-2 text-sm">
                {preview.data.text}
              </pre>
              <p className="text-sm text-ink-muted">
                Variables: {preview.data.variables.map((name) => `{{${name}}}`).join(', ')}. The
                real email carries a one-time invite link and a List-Unsubscribe header.
              </p>
            </div>
          )}
          {problem && <p role="alert">{problem}</p>}
          <div>
            <Button
              variant="primary"
              disabled={selected.length === 0 || campaign.trim().length === 0}
              loading={sending}
              onClick={send}
            >
              Send to {selected.length} {selected.length === 1 ? 'person' : 'people'}
            </Button>
          </div>
          {results.length > 0 && (
            <ul role="status">
              {results.map((result) => (
                <li key={result.name}>
                  {result.name}: {OUTCOMES[result.outcome] ?? result.outcome}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      <DataTable
        label="Enrollments"
        rows={enrollments.data ?? []}
        status={enrollments.isError ? 'error' : enrollments.isPending ? 'loading' : 'ready'}
        error={{
          message: describeProblem(enrollments.error).message,
          onRetry: () => enrollments.refetch(),
        }}
        empty={{ title: 'Nobody has been contacted yet.' }}
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.name}
        getRowHref={(row) => `/prospects/${row.prospectId}`}
        columns={[
          { id: 'name', header: 'Person', cell: (row) => row.name },
          { id: 'campaign', header: 'Campaign', cell: (row) => row.campaign },
          {
            id: 'state',
            header: 'State',
            cell: (row) =>
              row.sendOutcome === 'unknown'
                ? 'Outcome unknown: check before resending'
                : `${row.state.replaceAll('_', ' ')}${row.stopReason ? ` (${row.stopReason.replaceAll('_', ' ')})` : ''}`,
          },
          { id: 'sent', header: 'Sent', cell: (row) => at(row.sentAt) },
        ]}
      />
      <Button onClick={() => void enrollments.refetch()}>Refresh enrollments</Button>
    </div>
  );
}
