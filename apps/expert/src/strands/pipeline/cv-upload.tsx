import { ActionRow, Button, Field, FilePicker } from '@aptura/ui';
import { CvNotice } from './data-notice';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { EnsureGate, untilStopped, useAccess } from './access';
import {
  anySubmitMarker,
  ATTACH_REFUSALS,
  beginCvAttach,
  beginSharedWrite,
  endCvAttach,
  getCvAttach,
  isDefiniteRefusal,
  settleCvAttach,
  useAccountSubmitLock,
  useCvAttach,
} from './submit-locks';
import { withLimit } from './use-refresh';

const ACCEPTED_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
];
const MAX_BYTES = 10 * 1024 * 1024;
const FILE_RULES = 'PDF, Word (.docx) or plain text (.txt), up to 10 MB.';

type Stage = 'request' | 'upload' | 'confirm' | 'attach';
const STAGES: readonly { stage: Stage; label: string }[] = [
  { stage: 'request', label: 'Get an upload link' },
  { stage: 'upload', label: 'Send your file' },
  { stage: 'confirm', label: 'Check your file' },
  { stage: 'attach', label: 'Save it as your CV' },
];

type Ticket = { fileId: string; url: string; headers: Record<string, string> };
type Failure = { stage: Stage; message: string; final: boolean };

/** Reasons the API gives for a thrown error, in words for the expert. */
const reasonMessages: Readonly<Partial<Record<string, string>>> = {
  upload_pdf_encrypted: 'This PDF is password-protected. Upload a copy without a password.',
  upload_type_not_allowed: `This type of file is not allowed. Use a ${FILE_RULES}`,
  upload_too_large: 'The file is empty or too large. The limit is 10 MB.',
  upload_not_allowed: 'This upload is not allowed.',
  upload_mismatch: 'The uploaded file could not be verified. Try again to send a fresh copy.',
  upload_missing: 'The file has not reached storage yet. Try again.',
  file_not_found: 'We could not find that upload. Try again to upload the file afresh.',
  upload_unavailable: 'File checking is temporarily unavailable. Try again.',
  account_blocked:
    'Your account cannot change its CV right now. experts@aptura.example is a demo placeholder and is not monitored.',
};

/** Reasons `experts.attachCv` returns when it refuses. */
const refusals = {
  file_not_ready: 'Your file is still being checked. Try again in a moment.',
  cv_older_file:
    'A newer CV is already saved, so this upload cannot replace it. Try again to upload this file as a new CV.',
  account_blocked: reasonMessages.account_blocked ?? '',
  not_found: 'We could not find that upload. Try again to upload the file afresh.',
} as const;

type Refusal = keyof typeof refusals;
const isRefusal = (reason: string): reason is Refusal => Object.hasOwn(refusals, reason);
/**
 * Attach returns these for an inactive account or another role too, not only for a missing file.
 * So the pages must read again before they show anything private.
 */
const mayBeLostAccess = (reason: string) => reason === 'account_blocked' || reason === 'not_found';

/** How an attach ended. `uncertain` means that it may still reach the server. */
type Attached =
  | { kind: 'attached' }
  | { kind: 'refused'; reason: Refusal }
  | { kind: 'uncertain' }
  | { kind: 'blocked' };

function checkFile(file: File): string | null {
  if (!ACCEPTED_TYPES.includes(file.type))
    return `This file type is not allowed. Use a ${FILE_RULES}`;
  if (file.size === 0) return 'This file is empty.';
  if (file.size > MAX_BYTES) return 'This file is larger than 10 MB.';
  return null;
}

/** The browser sets Content-Length itself from the exact bytes of the file. */
function putHeaders(headers: Record<string, string>): Headers {
  const result = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'content-length') result.set(name, value);
  }
  return result;
}

class PutFailed extends Error {}

/** Resolves true when the link was no longer valid, so a new one is needed. */
async function putFile(ticket: Ticket, file: File, signal: AbortSignal): Promise<boolean> {
  let response: Response;
  try {
    response = await fetch(ticket.url, {
      method: 'PUT',
      headers: putHeaders(ticket.headers),
      body: file,
      signal,
      credentials: 'omit',
    });
  } catch {
    signal.throwIfAborted();
    throw new PutFailed();
  }
  if (response.ok) return false;
  if (response.status === 403) return true;
  throw new PutFailed();
}

/**
 * Chooses a CV, sends its exact bytes to storage, has the API check it, and makes it the
 * expert's current CV. After a failure it keeps the file and resumes at the failed stage.
 */
export function CvUpload(props: CvUploadProps) {
  return (
    <EnsureGate
      title="Could not load your CV"
      message="You can no longer see your CV. Try again to load it."
    >
      <CvFields {...props} />
    </EnsureGate>
  );
}

type CvUploadProps = {
  onAttached: (fileId: string) => void;
  /** Called with true while a chosen file has not been saved as the CV. */
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  /** True while the page is doing something that must not meet a new file or upload. */
  locked?: boolean | undefined;
  /** The same lock, read when something starts, before the screen shows `locked`. */
  lockRef?: { readonly current: boolean } | undefined;
  /** A file made from pasted text. Each new one is chosen as if it were picked. */
  pasted?: File | null | undefined;
};

function CvFields({ onAttached, onDirtyChange, locked, lockRef, pasted }: CvUploadProps) {
  const scope = usePrivateApi();
  const access = useAccess();
  // This throws if there is no query client, so these safety checks can never be off.
  const cache = useQueryClient();
  const accountId = usePrivateAccountId();
  // A Submit that is not settled may use this CV, on this page or another. While one is not,
  // nothing here may be chosen, uploaded or attached. It is checked again as each action starts.
  const submitting = useAccountSubmitLock(cache, accountId);
  const isLocked = () =>
    locked === true || lockRef?.current === true || anySubmitMarker(cache, accountId);
  // A CV attach that may still reach the server, from this page or an earlier one. Until it is
  // settled, no other CV may be chosen or saved, and only the person can retry that same file.
  const pending = useCvAttach(cache, accountId);
  const unsettled = pending !== undefined;
  // False while the only attempt is the one that is running, because it may well work.
  const unsure = unsettled && pending.attempts.some((id) => !pending.running.includes(id));
  const [checkState, setCheckState] = useState<'idle' | 'checking' | 'unchanged'>('idle');
  const stopCheck = useRef<(() => void) | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage | null>(null);
  const [completed, setCompleted] = useState<readonly Stage[]>([]);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [attachedId, setAttachedId] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  const ticket = useRef<Ticket | null>(null);
  const progress = useRef({ uploaded: false, confirmed: false });

  // A chosen file is unsaved until it has been attached as the CV.
  const dirty = file !== null && attachedId === null;
  const report = useRef(onDirtyChange);
  useEffect(() => {
    report.current = onDirtyChange;
  });
  useEffect(() => {
    report.current?.(dirty);
  }, [dirty]);
  useEffect(() => {
    // Nothing is left to lose once this goes away.
    return () => report.current?.(false);
  }, []);

  // Stop work when the page closes or the session changes.
  useEffect(() => {
    return () => {
      active.current?.abort();
      active.current = null;
      stopCheck.current?.();
    };
  }, [scope]);

  // Every refusal here may mean that access was lost, with no exceptions: the API also says
  // `file_not_found` when the account is inactive or has changed role, and only a new read can
  // tell. `access.tsx` hides and clears every page, even if this one has gone. It settles no CV.

  const restart = () => {
    ticket.current = null;
    progress.current = { uploaded: false, confirmed: false };
    setCompleted([]);
  };

  function choose(files: File[]) {
    if (active.current || isLocked() || getCvAttach(cache, accountId) !== undefined) return;
    const [chosen] = files;
    restart();
    setFailure(null);
    setAttachedId(null);
    setFile(chosen ?? null);
    setFileError(chosen ? checkFile(chosen) : null);
  }

  // Pasted text arrives as a new File each time the expert chooses "Use this text".
  const chooseRef = useRef(choose);
  useEffect(() => {
    chooseRef.current = choose;
  });
  useEffect(() => {
    if (pasted) chooseRef.current([pasted]);
  }, [pasted]);

  /**
   * Makes one uploaded file the current CV. Its marker is set before the request can be sent, and
   * only what `submit-locks.ts` allows can clear it. It throws what the request threw if the
   * attach was not sent or was definitely refused, or if it was stopped.
   */
  async function attach(fileId: string, signal: AbortSignal): Promise<Attached> {
    signal.throwIfAborted();
    const attempt = beginCvAttach(cache, accountId, fileId);
    if (attempt === null) return { kind: 'blocked' };
    const end = (result: Parameters<typeof endCvAttach>[3]) =>
      endCvAttach(cache, accountId, { fileId, attempt }, result);
    // `forWrite` calls this just before the request is sent, and never after a stop.
    let sent = false;
    const onStop = () => end(sent ? 'uncertain' : 'refused');
    signal.addEventListener('abort', onStop, { once: true });
    try {
      const result = await untilStopped(
        scope
          .forWrite(() => {
            signal.throwIfAborted();
            sent = true;
          })
          .experts.attachCv.mutate({ fileId }),
        signal,
        access,
        (late) => late.status === 'refused' && mayBeLostAccess(late.reason),
      );
      signal.throwIfAborted();
      if (result.status === 'refused') {
        const { reason } = result;
        if (isRefusal(reason)) {
          // `cv_older_file` proves that this file was attached before, so it is settled.
          end(reason === 'cv_older_file' ? 'attached' : 'refused');
          if (mayBeLostAccess(reason)) access.close();
          return { kind: 'refused', reason };
        }
      } else if (
        (result.status === 'attached' || result.status === 'already_attached') &&
        result.fileId === fileId
      ) {
        end('attached');
        return { kind: 'attached' };
      }
      end('uncertain');
      return { kind: 'uncertain' };
    } catch (error) {
      if (signal.aborted) throw error;
      if (!sent || isDefiniteRefusal(error, ATTACH_REFUSALS)) {
        end('refused');
        throw error;
      }
      end('uncertain');
      access.closeIfLost(error);
      return { kind: 'uncertain' };
    } finally {
      signal.removeEventListener('abort', onStop);
    }
  }

  /** Shows how an attach ended. While it is unsettled, the page shows that from its marker. */
  function showAttached(fileId: string, result: Attached) {
    if (result.kind === 'attached') {
      setAttachedId(fileId);
      setStage(null);
      onAttached(fileId);
    } else if (result.kind === 'refused') {
      const { reason } = result;
      if (reason === 'file_not_ready') progress.current.confirmed = false;
      else if (reason !== 'account_blocked') restart();
      // A refusal settles only its own try, so do not offer a new upload after an earlier one.
      const earlier = reason !== 'account_blocked' && getCvAttach(cache, accountId) !== undefined;
      setFailure({
        stage: 'attach',
        message: earlier
          ? 'This try did not save your CV, but an earlier one still might.'
          : reason === 'cv_older_file' && file === null
            ? 'A newer CV is already saved.'
            : refusals[reason],
        final: reason === 'account_blocked',
      });
    }
  }

  /** Started only by the person, and only for the exact file that is not settled. */
  async function retryAttach() {
    const fileId = getCvAttach(cache, accountId)?.fileId;
    if (fileId === undefined || active.current || stopCheck.current || isLocked()) return;
    const controller = new AbortController();
    active.current = controller;
    const endWrite = beginSharedWrite(cache, accountId);
    setFailure(null);
    setCheckState('idle');
    setStage('attach');
    try {
      showAttached(fileId, await attach(fileId, controller.signal));
    } catch (error) {
      if (controller.signal.aborted || access.closeIfLost(error)) return;
      setFailure({ stage: 'attach', message: describeProblem(error).message, final: false });
    } finally {
      endWrite();
      if (active.current === controller || active.current === null) {
        active.current = null;
        setStage(null);
      }
    }
  }

  /** Asks the server now which CV is current. It sends nothing that could change it. */
  async function checkCurrent() {
    const fileId = getCvAttach(cache, accountId)?.fileId;
    if (fileId === undefined || active.current || stopCheck.current) return;
    setFailure(null);
    setCheckState('checking');
    let settled = false;
    try {
      settled = await settleCvAttach(cache, accountId, async () => {
        // Not through the query cache, which could give a read that started earlier.
        const details = scope.rpc.experts.myDetails.query();
        // The limit and leaving end only the wait, not the request. A later answer that access
        // was lost still closes every page. Any other late answer changes nothing, because
        // `settleCvAttach` has already stopped waiting for it.
        details.catch(access.closeIfLost);
        const { result, cancel } = withLimit(details);
        stopCheck.current = cancel;
        const read = await result;
        if (!read.ok || access.isStale()) throw new Error('This read cannot be used');
        return read.value.cv.fileId;
      });
    } catch {
      // It is still not known.
    } finally {
      stopCheck.current = null;
      setCheckState(settled ? 'idle' : 'unchanged');
    }
    if (settled) showAttached(fileId, { kind: 'attached' });
  }

  async function run() {
    if (file === null || active.current || checkFile(file) !== null) return;
    if (isLocked() || getCvAttach(cache, accountId) !== undefined) return;
    const controller = new AbortController();
    active.current = controller;
    const endWrite = beginSharedWrite(cache, accountId);
    const { signal } = controller;
    const rpc = scope.forWrite(() => signal.throwIfAborted());
    setFailure(null);
    let current: Stage = 'request';
    const enter = (next: Stage) => {
      current = next;
      setStage(next);
    };
    const finish = (stageDone: Stage) => setCompleted((done) => [...new Set([...done, stageDone])]);
    let renewed = false;
    try {
      for (;;) {
        if (ticket.current === null) {
          enter('request');
          progress.current = { uploaded: false, confirmed: false };
          ticket.current = await untilStopped(
            rpc.files.requestUpload.mutate({
              purpose: 'cv',
              contentType: file.type,
              bytes: file.size,
            }),
            signal,
            access,
          );
        }
        finish('request');
        if (!progress.current.uploaded) {
          enter('upload');
          if (await putFile(ticket.current, file, signal)) {
            // The link ran out. Ask for a new one once, then stop and say so.
            ticket.current = null;
            if (!renewed) {
              renewed = true;
              continue;
            }
            throw new PutFailed();
          }
          progress.current.uploaded = true;
        }
        finish('upload');
        if (!progress.current.confirmed) {
          enter('confirm');
          await untilStopped(
            rpc.files.confirmUpload.mutate({ fileId: ticket.current.fileId }),
            signal,
            access,
          );
          progress.current.confirmed = true;
        }
        finish('confirm');
        enter('attach');
        const { fileId } = ticket.current;
        showAttached(fileId, await attach(fileId, signal));
        return;
      }
    } catch (error) {
      if (access.closeIfLost(error)) return;
      if (signal.aborted) {
        // The session changed. The old upload link belongs to the old session.
        if (active.current === null) {
          restart();
          // If the attach may have been sent, its marker shows what to do instead.
          if (getCvAttach(cache, accountId) === undefined) {
            setFailure({
              stage: current,
              message: 'The upload was interrupted. Try again.',
              final: false,
            });
          }
        }
        return;
      }
      if (error instanceof PutFailed) {
        setFailure({
          stage: 'upload',
          message:
            ticket.current === null
              ? 'The upload link expired. Try again to get a new one.'
              : 'Your file did not finish sending. Check your connection and try again.',
          final: false,
        });
        return;
      }
      const problem = describeProblem(error);
      const reason = problem.reason ?? '';
      if (reason === 'upload_mismatch' || reason === 'file_not_found') restart();
      if (reason === 'upload_missing') progress.current.uploaded = false;
      setFailure({
        stage: current,
        message: reasonMessages[reason] ?? problem.message,
        final: reason === 'account_blocked' || reason === 'expert_erased',
      });
    } finally {
      endWrite();
      // A newer upload may already be running, and it owns the progress shown.
      if (active.current === controller || active.current === null) {
        active.current = null;
        setStage(null);
      }
    }
  }

  const busy = stage !== null;
  const stateOf = (item: Stage) =>
    failure?.stage === item
      ? 'Failed'
      : completed.includes(item) && failure?.stage !== item
        ? 'Done'
        : stage === item
          ? 'In progress'
          : 'Waiting';

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* A page that sets `locked` explains why itself. */}
      {submitting && locked !== true && (
        <p role="status">
          Your CV cannot be changed while a Submit is waiting for its answer. Open that application
          and check it. If its status does not change, note that experts@aptura.example is a demo
          placeholder and is not monitored.
        </p>
      )}
      <CvNotice />
      <Field label="Your CV" hint={`Allowed: ${FILE_RULES}`} error={fileError ?? undefined}>
        <FilePicker
          files={file ? [file] : []}
          onFilesChange={choose}
          accept=".pdf,.docx,.txt,application/pdf,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          buttonLabel={file ? 'Choose a different file' : 'Choose file'}
          disabled={busy || locked === true || submitting || unsettled}
        />
      </Field>
      {unsure && (
        <div className="flex flex-col items-start gap-2">
          <p role="status">
            We could not confirm that your CV was saved. It may still be saved, so you cannot choose
            another CV or submit an application yet. Try saving that same CV again, or check which
            CV is saved. If this message stays, you cannot continue, so contact the team at
            experts@aptura.example (demo placeholder; not monitored).
          </p>
          <ActionRow>
            <Button
              onClick={retryAttach}
              loadingLabel="Saving…"
              disabled={locked === true || submitting || checkState === 'checking'}
            >
              Try saving that CV again
            </Button>
            <Button onClick={checkCurrent} disabled={busy || checkState === 'checking'}>
              Check which CV is saved
            </Button>
          </ActionRow>
          {checkState === 'unchanged' && (
            <p role="status">We still cannot confirm that this CV was saved.</p>
          )}
        </div>
      )}
      {file !== null && fileError === null && attachedId === null && (
        <ol aria-label="Upload progress" className="flex flex-col gap-1 text-sm">
          {STAGES.map(({ stage: item, label }) => (
            <li key={item} aria-current={stage === item ? 'step' : undefined}>
              {label}: {stateOf(item)}
            </li>
          ))}
        </ol>
      )}
      {failure && (
        <p role="alert" className="font-medium text-danger">
          {failure.message}
        </p>
      )}
      {attachedId !== null && <p role="status">Your CV is saved. Applications will use this CV.</p>}
      {attachedId === null && !unsure && (
        <Button
          onClick={run}
          loadingLabel="Working…"
          disabled={
            file === null ||
            fileError !== null ||
            failure?.final === true ||
            locked === true ||
            submitting
          }
        >
          {failure ? 'Try again' : 'Upload CV'}
        </Button>
      )}
    </div>
  );
}
