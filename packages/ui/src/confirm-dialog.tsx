import { AlertDialog } from 'radix-ui';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Button } from './button.js';
import { useDensity } from './density.js';
import { dialogStyles, overlayStyles } from './dialog.js';
import { Field } from './field.js';
import { Textarea } from './input.js';
import { useAsyncAction } from './use-async-action.js';
import { useReturnFocus } from './use-return-focus.js';

export type ConfirmReason = {
  label: string;
  hint?: ReactNode;
  required?: boolean;
  /** Shown when a required reason is missing. */
  requiredMessage?: string;
};

export type ConfirmDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  /** Say what will happen, and who will notice. */
  description: ReactNode;
  /** Use a verb, such as "Decline", rather than "OK". */
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'default' | 'danger';
  /** Adds a text box for a reason. */
  reason?: ConfirmReason;
  /**
   * Gets the trimmed reason, or an empty string. The dialog closes when this finishes. If it
   * throws or rejects, the dialog stays open with an error, and what was typed is kept.
   */
  onConfirm: (reason: string) => unknown;
  /** Turns an error into text to show. The default is a general message. */
  getErrorMessage?: (error: unknown) => string;
};

const defaultErrorMessage = (): string => 'Something went wrong. Please try again.';

/**
 * Asks before doing something that matters. People cannot close it while the action is running. If
 * the app closes it anyway, the late result is ignored, including any error, so handle errors in
 * `onConfirm` if they still matter by then. To switch record without closing, change its `key`.
 */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const { open, onOpenChange, title, description, reason } = props;
  const density = useDensity();
  const focus = useReturnFocus();
  const [opening, setOpening] = useState({ open, id: 0 });
  if (opening.open !== open) {
    setOpening({ open, id: opening.id + (open ? 1 : 0) });
  }

  const committedOpening = useRef(opening.id);
  useLayoutEffect(() => {
    committedOpening.current = opening.id;
  }, [opening.id]);

  const contentRef = useRef<HTMLDivElement>(null);
  const returnFocusPending = useRef(false);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const busyRef = useRef(false);

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (open && !busyRef.current) onOpenChange(next);
      }}
    >
      {/* Radix can retain this portal for an exit animation. A reopen needs a fresh focus scope. */}
      <AlertDialog.Portal key={opening.id}>
        <AlertDialog.Overlay className={overlayStyles} inert={!open} />
        <AlertDialog.Content
          ref={contentRef}
          aria-hidden={!open || undefined}
          inert={!open}
          data-density={density}
          className={dialogStyles}
          onOpenAutoFocus={(event) => {
            // During a rapid reopen, the old dialog may have left focus on body.
            if (!returnFocusPending.current || document.activeElement !== document.body) {
              focus.remember();
            }
            returnFocusPending.current = true;
            // Without a reason box, Radix focuses Cancel, which is the safe choice.
            if (reason) {
              event.preventDefault();
              reasonRef.current?.focus();
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (committedOpening.current !== opening.id || contentRef.current) return;
            returnFocusPending.current = false;
            focus.restore(event);
          }}
        >
          <div className="flex min-h-0 flex-col gap-stack overflow-y-auto p-card">
            <div className="flex flex-col gap-2">
              <AlertDialog.Title className="font-heading text-[1.75rem] leading-tight tracking-[-0.01em]">
                {title}
              </AlertDialog.Title>
              <AlertDialog.Description className="text-ink-muted">
                {description}
              </AlertDialog.Description>
            </div>
            {/* Removed when the dialog closes, so each opening has its own reason, error and
                busy state. */}
            {open && <ConfirmBody {...props} reasonRef={reasonRef} busyRef={busyRef} />}
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

function ConfirmBody({
  onOpenChange,
  confirmLabel,
  cancelLabel = 'Cancel',
  tone = 'default',
  reason,
  onConfirm,
  getErrorMessage = defaultErrorMessage,
  reasonRef,
  busyRef,
}: ConfirmDialogProps & {
  reasonRef: RefObject<HTMLTextAreaElement | null>;
  busyRef: RefObject<boolean>;
}) {
  const [text, setText] = useState('');
  const [reasonMissing, setReasonMissing] = useState(false);
  const [missingAttempts, setMissingAttempts] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const isCurrent = useRef(false);

  // This component lasts for one opening. Once that ends, a late result must change nothing.
  useLayoutEffect(() => {
    isCurrent.current = true;
    busyRef.current = false;
    return () => {
      isCurrent.current = false;
      busyRef.current = false;
    };
  }, [busyRef]);

  // Waits until the error is on the page and linked to the box, so screen readers read both.
  useEffect(() => {
    if (missingAttempts > 0) reasonRef.current?.focus();
  }, [missingAttempts, reasonRef]);

  const confirm = useAsyncAction(async () => {
    const trimmed = text.trim();
    if (reason?.required && trimmed === '') {
      setReasonMissing(true);
      setMissingAttempts((count) => count + 1);
      return;
    }
    setFailure(null);
    busyRef.current = true;
    try {
      await onConfirm(trimmed);
      if (!isCurrent.current) return;
      busyRef.current = false;
      onOpenChange(false);
    } catch (error) {
      if (!isCurrent.current) return;
      busyRef.current = false;
      setFailure(getErrorMessage(error));
    }
  });

  return (
    <>
      {reason && (
        <Field
          label={reason.label}
          hint={reason.hint}
          required={reason.required}
          optional={!reason.required}
          error={
            reasonMissing ? (reason.requiredMessage ?? 'Enter a reason to continue.') : undefined
          }
        >
          <Textarea
            ref={reasonRef}
            rows={3}
            value={text}
            readOnly={confirm.pending}
            onChange={(event) => {
              setText(event.target.value);
              if (event.target.value.trim() !== '') setReasonMissing(false);
            }}
          />
        </Field>
      )}
      {failure && (
        <p role="alert" className="rounded-md bg-danger-tint p-3 text-sm text-danger-ink">
          {failure}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <AlertDialog.Cancel asChild>
          <Button aria-disabled={confirm.pending || undefined}>{cancelLabel}</Button>
        </AlertDialog.Cancel>
        <Button
          variant={tone === 'danger' ? 'danger' : 'primary'}
          loading={confirm.pending}
          onClick={() => confirm.run()}
        >
          {confirmLabel}
        </Button>
      </div>
    </>
  );
}
