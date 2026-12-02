import {
  ActionRow,
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Field,
  formatDateTime,
  cursorBarProps,
  LoadMoreBar,
  TableToolbar,
  Textarea,
  useCursorQuery,
  useTableParams,
} from '@aptura/ui';
import { useRef, useState } from 'react';
import { AccessBoundary, watchAccess } from '../../access';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';
import { useUrlParams } from '../../url-params';

type Held = Awaited<
  ReturnType<ApiScope['rpc']['assessments']['heldResults']['list']['query']>
>['items'][number];

/** The server's floor for a note on a fail (compliance C63). */
const FAIL_NOTE_MIN = 10;

/**
 * Quiz attempts on a job set to "Hold results for review". The expert sees no score until ops
 * releases a pass or fail here. The score is for ops only.
 */
export default function Page() {
  return (
    <AccessBoundary subject="held results">
      <HeldResults />
    </AccessBoundary>
  );
}

function HeldResults() {
  const scope = usePrivateApi();
  const params = useTableParams(useUrlParams());
  const held = useCursorQuery<Held>({
    key: ['assessments', 'held', params.search],
    owner: scope,
    getId: (row) => row.attemptId,
    fetchPage: (cursor, signal) =>
      watchAccess(
        scope.queryClient,
        scope.rpc.assessments.heldResults.list.query({ cursor, search: params.search }, { signal }),
        signal,
      ),
  });
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="text-ink-muted">
        These experts scored below the pass mark on a quiz that holds fails for review. They see
        “Waiting for your result” until you release a pass or fail. The score is a suggestion; you
        decide.
      </p>
      <TableToolbar
        search={{
          label: 'Search by expert or quiz',
          value: params.searchText,
          onChange: params.setSearch,
        }}
      />
      {held.status === 'loading' && held.items.length === 0 ? (
        <p role="status">Loading held results…</p>
      ) : held.status === 'error' ? (
        <ErrorState message={describeProblem(held.error).message} onRetry={held.reload} />
      ) : held.items.length === 0 ? (
        <EmptyState
          title={params.search ? 'No held results match.' : 'Nothing waiting for review.'}
          titleAs="p"
        />
      ) : (
        <>
          <ul aria-label="Held results" className="flex list-none flex-col gap-3 p-0">
            {held.items.map((row) => (
              <li key={row.attemptId}>
                <HeldRow row={row} onReleased={held.reload} />
              </li>
            ))}
          </ul>
          <LoadMoreBar
            {...cursorBarProps(
              held,
              'More held results',
              (error) => describeProblem(error).message,
            )}
          />
        </>
      )}
    </div>
  );
}

function HeldRow({ row, onReleased }: { row: Held; onReleased: () => void }) {
  const { rpc, queryClient } = usePrivateApi();
  const [note, setNote] = useState('');
  const [sending, setSending] = useState<'pass' | 'fail' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // One request ID per decision, so a retry after a lost reply can't release twice.
  const requestId = useRef(crypto.randomUUID());

  async function release(passed: boolean) {
    if (!passed && note.trim().length < FAIL_NOTE_MIN) {
      setProblem(`Say why this is a fail, in at least ${FAIL_NOTE_MIN} characters.`);
      return;
    }
    setSending(passed ? 'pass' : 'fail');
    setProblem(null);
    try {
      await watchAccess(
        queryClient,
        rpc.assessments.heldResults.release.mutate({
          attemptId: row.attemptId,
          requestId: requestId.current,
          passed,
          ...(note.trim() === '' ? {} : { note: note.trim() }),
        }),
      );
      onReleased();
    } catch (error) {
      setProblem(describeProblem(error).message);
    } finally {
      setSending(null);
    }
  }

  const answered =
    row.questions === null
      ? `${row.answered} answered`
      : `${row.answered} of ${row.questions} questions answered`;
  return (
    <Card>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="font-heading text-xl wrap-anywhere">{row.expertName}</h2>
            <p className="text-ink-muted wrap-anywhere">
              {row.title}
              {row.jobTitle ? ` · for ${row.jobTitle}` : ''}
            </p>
          </div>
          <Badge tone={row.suggestedPass ? 'success' : 'warning'}>
            {row.suggestedPass ? 'Score suggests pass' : 'Score suggests fail'}
          </Badge>
        </div>
        <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[9rem_minmax(0,1fr)]">
          <dt className="text-ink-muted">Score (ops only)</dt>
          <dd className="tabular-nums">
            {row.autoScore === null ? 'Not marked' : `${row.autoScore} / 100`} (pass mark{' '}
            {row.passScore})
          </dd>
          <dt className="text-ink-muted">Answers</dt>
          <dd>
            {answered}
            {row.endReason === 'time_limit' ? ', handed in when time ran out' : ''}
          </dd>
          <dt className="text-ink-muted">Handed in</dt>
          <dd>{row.submittedAt ? formatDateTime(row.submittedAt, { timeZone: 'UTC' }) : '—'}</dd>
        </dl>
        <Field
          label="Note"
          hint={`Required to release a fail (at least ${FAIL_NOTE_MIN} characters). The expert isn't shown it in the app, but notes are part of their record and are disclosed if they ask for their data.`}
        >
          <Textarea
            rows={2}
            maxLength={1000}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </Field>
        {problem && (
          <p role="alert" className="font-medium text-danger">
            {problem}
          </p>
        )}
        <ActionRow>
          <Button
            variant="primary"
            loading={sending === 'pass'}
            disabled={sending !== null}
            aria-label={`Release pass for ${row.expertName}`}
            onClick={() => void release(true)}
          >
            Release pass
          </Button>
          <Button
            loading={sending === 'fail'}
            disabled={sending !== null}
            aria-label={`Release fail for ${row.expertName}`}
            onClick={() => void release(false)}
          >
            Release fail
          </Button>
        </ActionRow>
      </div>
    </Card>
  );
}
