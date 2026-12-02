import {
  Button,
  ButtonLink,
  Card,
  CardSkeleton,
  EmptyState,
  ErrorState,
  formatDate,
  formatDateTime,
  formatPay,
  Loading,
} from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessBoundary, watchAccess } from '../../access';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import {
  assignExpert,
  readAssignments,
  readPreview,
  readReadyExperts,
  type Cursor,
  type Expected,
  type Refusal,
  type Saved,
  type Terms,
} from './staffing-api';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const staffingKey = (projectId: string) => ['pipeline', 'staffing', projectId] as const;

/** True when ops can no longer see this. Everything private must then be cleared. */
function isGone(error: unknown): boolean {
  const { status, unavailable } = describeProblem(error);
  return unavailable || status === 401 || status === 403;
}

const REASONS: Record<Extract<Refusal, { status: 'not_eligible' }>['reason'], string> = {
  account_inactive: "This expert's account is not active.",
  pool_paused: 'This expert is paused, so they cannot be assigned.',
  pool_blocked: 'This expert is blocked, so they cannot be assigned.',
  project_not_active: 'The project is not active.',
  no_ready_application: 'This expert has no ready application for this project.',
  selection_changed: "This expert's application or agreement has changed. Review it again.",
  terms_unavailable: 'The agreed terms are not available.',
  result_updating: 'A test result is still updating. Check again soon.',
  hours_unavailable: 'This expert does not have enough hours available.',
  terms_changed: 'The agreed terms have changed. Review them again.',
  project_full: 'This project already has all the people it needs.',
};

function refusalText(refusal: Refusal): string {
  switch (refusal.status) {
    case 'needs_consent':
      return 'This expert must agree to the project terms first.';
    case 'needs_renewal': {
      const names = { identity: 'identity check', contract: 'signed agreement' };
      return `This expert needs a current ${refusal.steps.map((step) => names[step]).join(' and ')}.`;
    }
    case 'needs_test': {
      const count = refusal.assessmentIds.length;
      return `This expert still needs to pass ${count} required ${count === 1 ? 'test' : 'tests'}.`;
    }
    case 'not_eligible':
      return REASONS[refusal.reason];
  }
}

function TermsList({ terms }: { terms: Terms | null }) {
  if (terms === null) return <p>The terms for this assignment were not saved.</p>;
  const rows = [
    ['Pay', `${formatPay(terms)} (${terms.currency})`],
    ['Estimated hours per week', terms.hoursPerWeek ?? 'Not specified'],
    [
      'Start date',
      terms.startsOn === null ? 'Not specified' : formatDate(terms.startsOn, { timeZone: 'UTC' }),
    ],
  ] as const;
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-ink-muted">{label}</dt>
          <dd className="wrap-anywhere">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function SavedDetails({ saved }: { saved: Saved }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="wrap-anywhere">{saved.jobTitle ?? 'The job title is not available.'}</p>
      <p>
        {saved.assignedAt === null
          ? 'The assignment date is not available.'
          : `Assigned ${formatDateTime(saved.assignedAt, { timeZone: 'UTC' })}`}
      </p>
      <TermsList terms={saved.terms} />
    </div>
  );
}

type ListProps = { projectId: string; onGone: () => void };

/** Tells the whole page when any read loses access, so everything private is cleared. */
function useGone(error: unknown, onGone: () => void): boolean {
  const gone = error !== null && isGone(error);
  useEffect(() => {
    if (gone) onGone();
  }, [gone, onGone]);
  return gone;
}

function ListState({
  label,
  failed,
  onRetry,
}: {
  label: string;
  failed: boolean;
  onRetry: () => unknown;
}) {
  return failed ? (
    <ErrorState title={`Could not load ${label}`} message="Please try again." onRetry={onRetry} />
  ) : (
    <Loading label={`Loading ${label}…`}>
      <CardSkeleton />
    </Loading>
  );
}

const outOfDate = <p role="alert">We could not check for changes. This list may be out of date.</p>;

function ReadyPage({
  projectId,
  cursor,
  onGone,
  onReview,
}: ListProps & { cursor: string | null; onReview: (expertId: string) => void }) {
  const { query } = usePrivateApi();
  const [showNext, setShowNext] = useState(false);
  const page = useQuery(
    query([...staffingKey(projectId), 'ready', cursor], (rpc, signal) =>
      readReadyExperts(rpc, { projectId, cursor }, signal),
    ),
  );
  if (useGone(page.error, onGone)) return null;
  if (page.data === undefined) {
    return <ListState label="ready people" failed={page.isError} onRetry={() => page.refetch()} />;
  }
  const { project, items, nextCursor } = page.data;
  return (
    <div className="flex flex-col gap-4">
      {page.isError && outOfDate}
      {cursor === null && (
        <p className="wrap-anywhere">
          Project: {project.name} ({project.status})
        </p>
      )}
      {items.length === 0 && cursor === null && (
        <EmptyState
          title="No one is ready for this project yet."
          description="People appear here after they finish onboarding."
          titleAs="p"
        />
      )}
      <ul
        role="list"
        className="flex flex-col divide-y divide-line-soft rounded-xl border border-line empty:hidden"
      >
        {items.map(({ expertId, fullName, jobTitle }) => (
          <li
            key={expertId}
            className="flex flex-wrap items-center justify-between gap-3 px-cell-x py-cell-y"
          >
            <span className="min-w-0 wrap-anywhere">
              <strong>{fullName}</strong>, {jobTitle}
            </span>
            <Button aria-label={`Review ${fullName}`} onClick={() => onReview(expertId)}>
              Review
            </Button>
          </li>
        ))}
      </ul>
      {nextCursor !== null &&
        (showNext ? (
          <ReadyPage
            projectId={projectId}
            cursor={nextCursor}
            onGone={onGone}
            onReview={onReview}
          />
        ) : (
          <Button className="self-start" onClick={() => setShowNext(true)}>
            Show more ready people
          </Button>
        ))}
    </div>
  );
}

function AssignmentsPage({ projectId, cursor, onGone }: ListProps & { cursor: Cursor | null }) {
  const { query } = usePrivateApi();
  const [showNext, setShowNext] = useState(false);
  const page = useQuery(
    query([...staffingKey(projectId), 'assignments', cursor], (rpc, signal) =>
      readAssignments(rpc, { projectId, cursor }, signal),
    ),
  );
  if (useGone(page.error, onGone)) return null;
  if (page.data === undefined) {
    return (
      <ListState label="current assignments" failed={page.isError} onRetry={() => page.refetch()} />
    );
  }
  const { items, nextCursor } = page.data;
  return (
    <div className="flex flex-col gap-4">
      {page.isError && outOfDate}
      {items.length === 0 && cursor === null && (
        <EmptyState title="No one is assigned to this project yet." titleAs="p" />
      )}
      <ul role="list" className="flex flex-col gap-4">
        {items.map(({ fullName, expertId: _expertId, ...saved }) => (
          <li key={saved.assignmentId}>
            <Card title={<span className="wrap-anywhere">{fullName}</span>} headingLevel={3}>
              <SavedDetails saved={saved} />
            </Card>
          </li>
        ))}
      </ul>
      {nextCursor !== null &&
        (showNext ? (
          <AssignmentsPage projectId={projectId} cursor={nextCursor} onGone={onGone} />
        ) : (
          <Button className="self-start" onClick={() => setShowNext(true)}>
            Show more assignments
          </Button>
        ))}
    </div>
  );
}

type Notice =
  | { kind: 'unclear' }
  | { kind: 'refused'; refusal: Refusal }
  | { kind: 'saved'; assignmentId: string };

/** Reviews one exact person. Assign sends back exactly what the latest preview gave. */
function Review({
  projectId,
  expertId,
  onGone,
  onClose,
}: ListProps & { expertId: string; onClose: () => void }) {
  const { rpc, query } = usePrivateApi();
  const cache = useQueryClient();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [sending, setSending] = useState(false);
  // Two clicks can arrive before React shows the button as busy.
  const busy = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => panel.current?.focus(), []);
  const preview = useQuery(
    query([...staffingKey(projectId), 'preview', expertId], (api, signal) =>
      readPreview(api, { projectId, expertId }, signal),
    ),
  );
  const refresh = () => cache.invalidateQueries({ queryKey: staffingKey(projectId) });

  async function assign(expected: Expected) {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    try {
      let next: Notice;
      try {
        const reply = await watchAccess(
          cache,
          assignExpert(rpc, { projectId, expertId, expected }),
        );
        next =
          'assignmentId' in reply
            ? { kind: 'saved', assignmentId: reply.assignmentId }
            : { kind: 'refused', refusal: reply };
      } catch (error) {
        if (isGone(error)) {
          onGone();
          return;
        }
        // It may have been saved, so check the real status. Never send it again here.
        next = { kind: 'unclear' };
      }
      setNotice(next);
      await refresh();
    } finally {
      busy.current = false;
      setSending(false);
    }
  }

  if (useGone(preview.error, onGone)) return null;
  const fresh = preview.isSuccess && !preview.isFetching;
  return (
    <div ref={panel} tabIndex={-1}>
      <Card
        title={
          <span className="wrap-anywhere">
            {preview.data === undefined
              ? 'Review assignment'
              : `Review ${preview.data.person?.fullName ?? 'erased expert'}`}
          </span>
        }
        actions={
          <Button variant="ghost" aria-disabled={sending || undefined} onClick={onClose}>
            Close review
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          {renderNotice()}
          {preview.data === undefined ? (
            <ListState
              label="this person"
              failed={preview.isError}
              onRetry={() => preview.refetch()}
            />
          ) : (
            <>
              {preview.isError && (
                <p role="alert">
                  We could not check the latest status. These details may be out of date.
                </p>
              )}
              {renderResult(preview.data)}
              <Button
                className="self-start"
                loading={preview.isFetching}
                loadingLabel="Checking…"
                onClick={refresh}
              >
                Check again
              </Button>
            </>
          )}
        </div>
      </Card>
    </div>
  );

  function renderNotice(): ReactNode {
    if (notice === null) return null;
    if (notice.kind === 'refused') return <p role="alert">{refusalText(notice.refusal)}</p>;
    const result = preview.data?.result;
    if (notice.kind === 'unclear') {
      if (fresh && result?.status === 'saved') {
        return <p role="status">This person has a saved assignment. The details are below.</p>;
      }
      return (
        <p role="alert">
          We can&apos;t tell if this was saved. We haven&apos;t sent it again, and the first request
          may still finish. Check the latest status before you do anything else.
        </p>
      );
    }
    return fresh &&
      result?.status === 'saved' &&
      result.assignment.assignmentId === notice.assignmentId ? (
      <p role="status">The assignment is saved.</p>
    ) : (
      <p role="alert">
        The assignment was accepted, but we haven&apos;t been able to show the saved details. Check
        again.
      </p>
    );
  }

  function renderResult({ project, person, result }: NonNullable<typeof preview.data>) {
    if (result.status === 'saved') {
      return (
        <>
          <h3 className="font-semibold">Saved assignment</h3>
          {person === null ? (
            <p>This expert&apos;s details have been erased.</p>
          ) : (
            <SavedDetails saved={result.assignment} />
          )}
        </>
      );
    }
    if (result.status !== 'can_assign') return <p>{refusalText(result)}</p>;
    const { expected } = result;
    return (
      <>
        <h3 className="font-semibold">Terms they agreed to</h3>
        <p className="wrap-anywhere">
          {result.jobTitle}, for {project.name}
        </p>
        <TermsList terms={expected.terms} />
        <Button
          variant="primary"
          className="max-w-full self-start whitespace-normal"
          loading={sending || preview.isFetching}
          loadingLabel={sending ? 'Assigning…' : 'Checking…'}
          aria-disabled={!fresh || undefined}
          onClick={() => {
            if (fresh) void assign(expected);
          }}
        >
          Assign {person?.fullName}
        </Button>
      </>
    );
  }
}

function Staffing({ projectId, ranking }: { projectId: string; ranking: ReactNode }) {
  const cache = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [revoked, setRevoked] = useState(false);
  // AccessBoundary handles a 401 or 403. This also covers a project that's no longer available,
  // and hides its ranking. Removing the queries stops any late reply bringing the data back.
  const onGone = useCallback(() => {
    cache.removeQueries({ queryKey: staffingKey(projectId) });
    setSelected(null);
    setRevoked(true);
  }, [cache, projectId]);
  if (revoked) {
    return (
      <ErrorState
        title="Could not load staffing"
        message="You can no longer see this project's staffing."
        onRetry={() => setRevoked(false)}
      />
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <Card title="Ready people" description="Review someone to check if they can be assigned now.">
        <ReadyPage projectId={projectId} cursor={null} onGone={onGone} onReview={setSelected} />
      </Card>
      {selected !== null && (
        <Review
          key={selected}
          projectId={projectId}
          expertId={selected}
          onGone={onGone}
          onClose={() => setSelected(null)}
        />
      )}
      <Card title="Current assignments">
        <AssignmentsPage projectId={projectId} cursor={null} onGone={onGone} />
      </Card>
      {ranking}
    </div>
  );
}

export default function Page({ params }: PageProps) {
  const projectId = (params.projectId ?? '').toLowerCase();
  const ranking = (
    <section aria-label="Candidate ranking">
      <PageSlot name="staffing-ranking" params={params} />
    </section>
  );
  if (!UUID.test(projectId)) {
    return (
      <div className="flex min-w-0 flex-col gap-6">
        <EmptyState
          title="This project does not exist."
          titleAs="p"
          action={<ButtonLink href="/projects">Back to projects</ButtonLink>}
        />
        {ranking}
      </div>
    );
  }
  return (
    <AccessBoundary
      key={projectId}
      subject="this project's staffing"
      note="Any rule changes you hadn't saved were cleared. If you'd just sent an assignment or saved rules, they may still go through, so check them once you have access."
    >
      <Staffing projectId={projectId} ranking={ranking} />
    </AccessBoundary>
  );
}
