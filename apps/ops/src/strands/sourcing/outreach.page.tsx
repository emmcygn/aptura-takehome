import {
  Button,
  Card,
  Checkbox,
  cursorTableProps,
  DataTable,
  Field,
  FilterChips,
  Input,
  TableToolbar,
  useCursorQuery,
  useTableParams,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';
import { useUrlParams } from '../../url-params';
import { SequencesLink } from './sequences-ui';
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

type Enrollment = Awaited<
  ReturnType<ApiScope['rpc']['outreach']['enrollments']['query']>
>['items'][number];

const ENROLLMENT_STATES: readonly { value: Enrollment['state']; label: string }[] = [
  { value: 'queued', label: 'Queued' },
  { value: 'sent', label: 'Sent' },
  { value: 'followed_up', label: 'Followed up' },
  { value: 'replied', label: 'Replied' },
  { value: 'converted', label: 'Converted' },
  { value: 'stopped', label: 'Stopped' },
];

type Part = { text: string; kind: 'text' | 'link' | 'break' };

/** The plain-text body as paragraphs, with URLs marked so the preview can show them as links. */
export function emailParagraphs(text: string): Part[][] {
  return text
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block !== '')
    .map((block) =>
      block.split('\n').flatMap((line, index): Part[] => [
        ...(index === 0 ? [] : [{ text: '', kind: 'break' as const }]),
        ...line
          .split(/(https?:\/\/\S+)/)
          .filter((piece) => piece !== '')
          .map((piece): Part => ({
            text: piece,
            kind: /^https?:\/\//.test(piece) ? 'link' : 'text',
          })),
      ]),
    );
}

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
  const enrollmentParams = useTableParams(useUrlParams(), { filters: ['state'], prefix: 'sent' });
  const enrollmentState = ENROLLMENT_STATES.find(
    ({ value }) => value === enrollmentParams.filters.state,
  )?.value;
  const enrollments = useCursorQuery<Enrollment>({
    key: ['sourcing', 'enrollments', enrollmentParams.search ?? null, enrollmentState ?? null],
    owner: scope,
    getId: (row) => row.id,
    fetchPage: (cursor, signal) =>
      scope.rpc.outreach.enrollments.query(
        { cursor, search: enrollmentParams.search, state: enrollmentState },
        { signal },
      ),
  });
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
      enrollments.reload();
      await candidates.refetch();
    } catch (error) {
      setProblem(describeProblem(error).message);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <SequencesLink />
      <p>
        Outreach goes to people, not list rows: one email per person per campaign. Emails never
        reach the people themselves: locally they land in Mailpit, and on the hosted demo they go to
        the demo's redirect inbox.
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
          {candidates.data && candidates.data.items.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span role="status" className="text-ink-muted">
                {selected.length} of {candidates.data.items.length} chosen
              </span>
              <span className="flex gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setSelected((candidates.data?.items ?? []).slice(0, 50).map(({ id }) => id))
                  }
                >
                  Choose all
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={selected.length === 0}
                  onClick={() => setSelected([])}
                >
                  Clear
                </Button>
              </span>
            </div>
          )}
          {candidates.data?.items.length === 0 && (
            <p className="text-ink-muted">No new prospects match. Try another search.</p>
          )}
          <ul
            aria-label="New prospects"
            className="flex max-h-[28rem] flex-col divide-y divide-line-soft overflow-y-auto rounded-lg border border-line empty:hidden"
          >
            {(candidates.data?.items ?? []).map((row) => (
              <li key={row.id} className="px-3 py-2.5">
                <Checkbox
                  aria-label={`Choose ${row.name}`}
                  label={
                    <span className="flex min-w-0 flex-col gap-1">
                      <span className="wrap-anywhere">
                        <span className="font-medium">{row.name}</span>{' '}
                        <span className="font-mono text-xs text-ink-muted">{row.displayId}</span>
                      </span>
                      <SourceChips sources={row.sources} />
                    </span>
                  }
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
            <div className="flex flex-col gap-2">
              <article
                aria-label="Email preview"
                className="overflow-hidden rounded-lg border border-line bg-canvas"
              >
                <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 border-b border-line bg-subtle px-4 py-3 text-sm">
                  <dt className="text-ink-muted">To</dt>
                  <dd className="wrap-anywhere">{preview.data.to}</dd>
                  <dt className="text-ink-muted">Subject</dt>
                  <dd className="font-medium wrap-anywhere">{preview.data.subject}</dd>
                </dl>
                <div className="flex flex-col gap-3 px-4 py-4 text-sm leading-6">
                  {emailParagraphs(preview.data.text).map((paragraph, index) => (
                    <p key={index} className="wrap-anywhere">
                      {paragraph.map((part, at) =>
                        part.kind === 'break' ? (
                          <br key={at} />
                        ) : part.kind === 'link' ? (
                          <span key={at} className="text-info underline underline-offset-2">
                            {part.text}
                          </span>
                        ) : (
                          <span key={at}>{part.text}</span>
                        ),
                      )}
                    </p>
                  ))}
                </div>
              </article>
              {selected.length === 0 && (
                <p className="text-sm text-ink-muted">
                  Showing a sample person. Choose people to preview the first one.
                </p>
              )}
              <details className="text-sm text-ink-muted">
                <summary className="cursor-pointer">
                  Template {preview.data.key} v{preview.data.version}
                </summary>
                <p className="mt-1">
                  Variables: {preview.data.variables.map((name) => `{{${name}}}`).join(', ')}. The
                  real email carries a one-time invite link and a List-Unsubscribe header.
                </p>
              </details>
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
      <TableToolbar
        search={{
          label: 'Search invites by name',
          value: enrollmentParams.searchText,
          onChange: enrollmentParams.setSearch,
        }}
        actions={<Button onClick={enrollments.reload}>Refresh enrollments</Button>}
        filters={
          <FilterChips
            label="Invite state"
            options={ENROLLMENT_STATES}
            value={enrollmentState}
            onChange={(value) => enrollmentParams.setFilter('state', value)}
          />
        }
      />
      <DataTable
        label="Enrollments"
        {...cursorTableProps(enrollments, (error) => describeProblem(error).message)}
        empty={{
          title:
            enrollmentParams.search || enrollmentState
              ? 'No invites match.'
              : 'Nobody has been contacted yet.',
        }}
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
    </div>
  );
}
