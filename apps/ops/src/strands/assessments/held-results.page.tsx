import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Field,
  formatDateTime,
  Textarea,
} from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { AccessBoundary, watchAccess } from '../../access';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';

type Held = Awaited<
  ReturnType<ApiScope['rpc']['assessments']['heldResults']['list']['query']>
>[number];

const heldKey = ['assessments', 'held'] as const;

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
  const { query } = usePrivateApi();
  const held = useQuery(
    query(heldKey, (api, signal) => api.assessments.heldResults.list.query(undefined, { signal })),
  );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="text-ink-muted">
        These experts handed in a quiz whose results are held for review. They see “Awaiting review”
        until you release a pass or fail. The score is a suggestion; you decide.
      </p>
      {held.isPending ? (
        <p role="status">Loading held results…</p>
      ) : held.isError ? (
        <ErrorState message={describeProblem(held.error).message} onRetry={() => held.refetch()} />
      ) : held.data.length === 0 ? (
        <EmptyState title="Nothing waiting for review." titleAs="p" />
      ) : (
        <ul aria-label="Held results" className="flex list-none flex-col gap-3 p-0">
          {held.data.map((row) => (
            <li key={row.attemptId}>
              <HeldRow row={row} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function HeldRow({ row }: { row: Held }) {
  const { rpc, queryClient } = usePrivateApi();
  const cache = useQueryClient();
  const [note, setNote] = useState('');
  const [sending, setSending] = useState<'pass' | 'fail' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // One request ID per decision, so a retry after a lost reply can't release twice.
  const requestId = useRef(crypto.randomUUID());

  async function release(passed: boolean) {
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
      await cache.invalidateQueries({ queryKey: heldKey });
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
        <Field label="Note" hint="For the team only. The expert never sees it." optional>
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
        <div className="flex flex-wrap gap-2">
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
        </div>
      </div>
    </Card>
  );
}
