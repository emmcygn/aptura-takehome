import {
  ActionRow,
  Button,
  ButtonLink,
  Card,
  EmptyState,
  ErrorState,
  Field,
  formatDateTime,
  Select,
  Textarea,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { AccessBoundary, watchAccess } from '../../access';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import { AvailabilityBadge } from './availability';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const reasons = [
  ['performance', 'Performance'],
  ['availability', 'Availability'],
  ['project_ended', 'Project ended'],
  ['expert_request', 'Expert request'],
  ['integrity', 'Integrity'],
  ['other', 'Other'],
] as const;
type Reason = (typeof reasons)[number][0];
const FREQUENCY = {
  any: 'Whenever there is something',
  weekly_digest: 'At most once a week',
  matching_only: 'Only matching projects',
} as const;
const TOPIC = {
  new_projects: 'New projects',
  bring_back: 'Bring back',
  reminders: 'Reminders',
} as const;
const reasonOptions = reasons.map(([value, label]) => ({ value, label }));
const reasonLabel = (value: string | null) =>
  reasons.find(([reason]) => reason === value)?.[1] ??
  value?.replaceAll('_', ' ') ??
  'Not recorded';
const at = (value: unknown) => formatDateTime(String(value), { timeZone: 'UTC' });

export default function Page({ params }: PageProps) {
  const expertId = params.expertId ?? '';
  if (!UUID.test(expertId)) return <EmptyState title="Expert not found." />;
  return (
    <AccessBoundary subject="this expert record">
      <ExpertRecord expertId={expertId} />
    </AccessBoundary>
  );
}

function ExpertRecord({ expertId }: { expertId: string }) {
  const scope = usePrivateApi();
  const key = ['pipeline', 'expert-record', expertId] as const;
  const record = useQuery(
    scope.query(key, (rpc, signal) =>
      watchAccess(scope.queryClient, rpc.experts.record.query({ expertId }, { signal }), signal),
    ),
  );
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function refresh() {
    await record.refetch();
  }

  /** True when the change was saved. */
  async function mutate(work: () => Promise<unknown>, success: string): Promise<boolean> {
    setBusy(true);
    setMessage(null);
    try {
      await watchAccess(scope.queryClient, work());
      setMessage(success);
      await refresh();
      return true;
    } catch (error) {
      setMessage(describeProblem(error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (record.data === undefined) {
    // An unknown or removed expert is not a failure to retry (swarm minor 9).
    if (record.isError && describeProblem(record.error).status === 404) {
      return (
        <div className="flex flex-col gap-2">
          <h2 className="font-heading text-2xl">Expert not found</h2>
          <p className="text-ink-muted">This expert does not exist, or their record was removed.</p>
          <p>
            <a href="/applicants">Back to applicants</a>
          </p>
        </div>
      );
    }
    return record.isError ? (
      <ErrorState
        message={describeProblem(record.error).message}
        onRetry={() => record.refetch()}
      />
    ) : (
      <p role="status">Loading expert record…</p>
    );
  }
  const data = record.data;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {record.isError && (
        <ErrorState
          message="We could not refresh this record. It may be out of date."
          onRetry={refresh}
        />
      )}
      {message && <p role="status">{message}</p>}
      <Card className="flex flex-col gap-2 wrap-anywhere">
        <h2 className="font-heading text-2xl">{data.profile.name}</h2>
        <p>{data.profile.headline ?? 'No headline'}</p>
        <p>Pool status: {data.profile.poolStatus}</p>
        <dl className="grid gap-1 sm:grid-cols-[12rem_1fr]">
          <dt>Legal name</dt>
          <dd>{data.profile.legalName ?? 'Not given'}</dd>
          <dt>Phone</dt>
          <dd>{data.profile.phone ?? 'Not given'}</dd>
          <dt>Country</dt>
          <dd>{data.profile.countryCode ?? 'Not given'}</dd>
          <dt>Time zone</dt>
          <dd>{data.profile.timezone ?? 'Not given'}</dd>
          <dt>Weekly availability</dt>
          <dd>{data.profile.weeklyHoursAvailable ?? 'Not given'}</dd>
        </dl>
      </Card>

      <Card className="flex flex-col gap-2 wrap-anywhere">
        <h2 className="font-heading text-xl">Availability and contact</h2>
        <div>
          <AvailabilityBadge availability={data.availability} />
        </div>
        <dl className="grid gap-1 sm:grid-cols-[12rem_1fr]">
          <dt>Available from</dt>
          <dd>{data.availability.availableFrom ?? 'Any time'}</dd>
          <dt>Available until</dt>
          <dd>{data.availability.availableUntil ?? 'No end date'}</dd>
          <dt>Last confirmed</dt>
          <dd>
            {data.availability.confirmedAt === null ? 'Never' : at(data.availability.confirmedAt)}
            {data.availability.stale && ' (check-in due)'}
          </dd>
          <dt>Channels</dt>
          <dd>{data.contactPreferences.channels.join(', ') || 'None'}</dd>
          <dt>How often</dt>
          <dd>{FREQUENCY[data.contactPreferences.frequency]}</dd>
          <dt>Topics</dt>
          <dd>
            {data.contactPreferences.topics.map((topic) => TOPIC[topic]).join(', ') ||
              'None (only offers and payments)'}
          </dd>
        </dl>
      </Card>

      <PageSlot name="expert-record" params={{ expertId }} />

      <Card className="flex flex-col gap-2">
        <h2 className="font-heading text-xl">Skills and fields</h2>
        <p>
          <strong>Skills:</strong> {data.profile.skills.join(', ') || 'None saved'}
        </p>
        <p>
          <strong>Fields:</strong> {data.profile.domains.join(', ') || 'None saved'}
        </p>
      </Card>

      <Card className="flex flex-col items-start gap-2">
        <h2 className="font-heading text-xl">Current CV</h2>
        {data.profile.cvFileId === null ? (
          <p>No current CV.</p>
        ) : (
          <CurrentCv fileId={data.profile.cvFileId} filename={data.profile.cvFilename} />
        )}
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="font-heading text-xl">Applications and stage history</h2>
        {data.applications.length === 0 ? (
          <p>No applications.</p>
        ) : (
          <ul className="space-y-4">
            {data.applications.map((application) => (
              <li
                key={application.id}
                className="border-t border-line pt-3 first:border-0 first:pt-0"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong>{application.jobTitle}</strong>
                  <ButtonLink href={`/applicants/${application.id}`}>Open application</ButtonLink>
                </div>
                <p>Status: {application.status.replaceAll('_', ' ')}</p>
                <ol className="mt-2 list-decimal pl-5">
                  {application.stages.map((stage) => (
                    <li key={stage.id}>
                      {stage.title ?? stage.kind}: {stage.status.replaceAll('_', ' ')}
                      {stage.score === null ? '' : ` (${stage.score}/100)`}
                    </li>
                  ))}
                  {application.history.map((event) => (
                    <li key={event.id}>
                      {event.type.replaceAll('_', ' ')} — {at(event.occurredAt)}
                    </li>
                  ))}
                </ol>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="flex flex-col gap-2">
        <h2 className="font-heading text-xl">Past quiz results</h2>
        {data.quizResults.length === 0 ? (
          <p>No quiz attempts.</p>
        ) : (
          <ul className="space-y-2">
            {data.quizResults.map((result) => (
              <li key={result.id}>
                {result.title}, attempt {result.attemptNumber}: {result.status}
                {result.score === null ? '' : `, ${result.score}/100`}
                {result.passed === null ? '' : result.passed ? ', passed' : ', not passed'}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="font-heading text-xl">Projects</h2>
        {data.projects.length === 0 ? (
          <p>No projects.</p>
        ) : (
          <ul className="space-y-4">
            {data.projects.map((project) => (
              <li key={project.id} className="border-t border-line pt-3 first:border-0 first:pt-0">
                <p>
                  <strong>{project.projectName}</strong> — {project.status}
                </p>
                <p>
                  Assigned {at(project.assignedAt)}
                  {project.endedAt ? `; ended ${at(project.endedAt)}` : ''}
                </p>
                {project.status === 'removed' && (
                  <p>
                    Removal reason: {reasonLabel(project.removalReason)}
                    {project.removalNote ? ` — ${project.removalNote}` : ''}
                  </p>
                )}
                {project.status === 'active' && (
                  <RemovalForm
                    label="Remove from project"
                    subject={project.projectName}
                    busy={busy}
                    onSubmit={(reason, note) =>
                      mutate(
                        () =>
                          scope.rpc.staffing.removeAssignment.mutate({
                            assignmentId: project.id,
                            reason,
                            ...(note ? { note } : {}),
                          }),
                        'The expert was removed from the project.',
                      )
                    }
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="font-heading text-xl">Private notes</h2>
        <p className="text-ink-muted">
          Experts aren&apos;t shown these notes in the app, but notes are part of their record and
          are disclosed if they ask for their data. Stick to facts.
        </p>
        <NoteForm
          busy={busy}
          onAdd={(body) =>
            mutate(
              () => scope.rpc.experts.addNote.mutate({ expertId, body }),
              'Private note added.',
            )
          }
        />
        {data.notes.length === 0 ? (
          <p>No private notes.</p>
        ) : (
          <ul className="space-y-2">
            {data.notes.map((note) => (
              <li key={note.id}>
                <p>{note.body}</p>
                <p className="text-sm text-ink-muted">
                  {note.authorName}, {at(note.createdAt)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="font-heading text-xl">Remove from pool</h2>
        {data.profile.poolStatus === 'blocked' ? (
          <p>
            Removed from pool
            {data.poolRemoval
              ? ` for ${reasonLabel(data.poolRemoval.reason)} on ${at(data.poolRemoval.occurredAt)}`
              : ''}
            .
          </p>
        ) : (
          <RemovalForm
            label="Remove from pool"
            subject="the pool"
            noteRequired
            busy={busy}
            onSubmit={(reason, note) =>
              mutate(
                () =>
                  scope.rpc.experts.removeFromPool.mutate({
                    expertId,
                    reason,
                    ...(note ? { note } : {}),
                  }),
                'The expert was removed from the pool.',
              )
            }
          />
        )}
      </Card>
    </div>
  );
}

function CurrentCv({ fileId, filename }: { fileId: string; filename: string | null }) {
  const { rpc } = usePrivateApi();
  const [problem, setProblem] = useState<string | null>(null);
  async function open() {
    setProblem(null);
    try {
      const reply = await rpc.files.viewCvOriginal.mutate({ fileId });
      const url = new URL(reply.url, location.origin);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid CV link');
      window.open(url.href, '_blank', 'noopener,noreferrer');
    } catch (error) {
      setProblem(describeProblem(error).message);
    }
  }
  return (
    <>
      <p>{filename ?? 'CV file'}</p>
      <Button onClick={() => void open()}>Open CV</Button>
      {problem && <p role="alert">{problem}</p>}
    </>
  );
}

function NoteForm({ busy, onAdd }: { busy: boolean; onAdd: (body: string) => Promise<boolean> }) {
  const [body, setBody] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = body.trim();
    if (!trimmed) return;
    // Keep the text if it wasn't saved, so it can be sent again.
    if (await onAdd(trimmed)) setBody('');
  }
  return (
    <form className="flex flex-col items-start gap-2" onSubmit={(event) => void submit(event)}>
      <Field label="New private note">
        <Textarea
          maxLength={5_000}
          value={body}
          onChange={(event) => setBody(event.target.value)}
        />
      </Field>
      <Button type="submit" disabled={busy || body.trim().length === 0}>
        Add private note
      </Button>
    </form>
  );
}

/** Removal is final, so the first press asks for a second, explicit one. */
/** The server's floor for a note on a pool removal (compliance C42). */
const REMOVAL_NOTE_MIN = 10;

function RemovalForm({
  label,
  subject,
  noteRequired = false,
  busy,
  onSubmit,
}: {
  label: string;
  subject: string;
  /** Removal from the pool always says why. */
  noteRequired?: boolean;
  busy: boolean;
  onSubmit: (reason: Reason, note: string) => Promise<boolean>;
}) {
  const [reason, setReason] = useState<Reason>('availability');
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (noteRequired && note.trim().length < REMOVAL_NOTE_MIN) {
      setConfirming(false);
      setProblem(`Say why, in at least ${REMOVAL_NOTE_MIN} characters.`);
      return;
    }
    setProblem(null);
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    await onSubmit(reason, note.trim());
  }
  return (
    <form className="flex flex-col items-start gap-2" onSubmit={(event) => void submit(event)}>
      <Field label={`Reason for removal from ${subject}`}>
        <Select
          options={reasonOptions}
          value={reason}
          onChange={(event) => {
            setConfirming(false);
            setReason(event.target.value as Reason);
          }}
        />
      </Field>
      <Field
        label={`Private note on removal from ${subject}${noteRequired ? '' : ' (optional)'}`}
        hint={
          noteRequired
            ? `Required, at least ${REMOVAL_NOTE_MIN} characters. Experts aren't shown it in the app, but notes are disclosed if they ask for their data.`
            : undefined
        }
        error={problem ?? undefined}
      >
        <Textarea
          maxLength={5_000}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </Field>
      {confirming && (
        <p role="status">
          This is recorded with the reason and time, and can't be undone. Press again to confirm.
        </p>
      )}
      <ActionRow>
        <Button type="submit" variant={confirming ? 'danger' : 'secondary'} disabled={busy}>
          {confirming ? `Confirm: ${label.toLowerCase()}` : label}
        </Button>
        {confirming && (
          <Button type="button" onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        )}
      </ActionRow>
    </form>
  );
}
