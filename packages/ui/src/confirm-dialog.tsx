import { AlertDialog } from 'radix-ui';
import { useRef, useState, type ReactNode, type RefObject } from 'react';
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

/** Asks before doing something that matters. It cannot be closed while the action is running. */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const { open, onOpenChange, title, description, reason } = props;
  const density = useDensity();
  const focus = useReturnFocus();
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);

  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={overlayStyles} />
        <AlertDialog.Content
          data-density={density}
          className={dialogStyles}
          onOpenAutoFocus={(event) => {
            focus.remember();
            // Without a reason box, Radix focuses Cancel, which is the safe choice.
            if (reason) {
              event.preventDefault();
              reasonRef.current?.focus();
            }
          }}
          onCloseAutoFocus={focus.restore}
        >
          <div className="flex min-h-0 flex-col gap-stack overflow-y-auto p-card">
            <div className="flex flex-col gap-2">
              <AlertDialog.Title className="font-heading text-2xl leading-tight">
                {title}
              </AlertDialog.Title>
              <AlertDialog.Description className="text-ink-muted">
                {description}
              </AlertDialog.Description>
            </div>
            {/* Removed when the dialog closes, so the reason and any error start fresh. */}
            <ConfirmBody {...props} reasonRef={reasonRef} onBusyChange={setBusy} />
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
  onBusyChange,
}: ConfirmDialogProps & {
  reasonRef: RefObject<HTMLTextAreaElement | null>;
  onBusyChange: (busy: boolean) => void;
}) {
  const [text, setText] = useState('');
  const [reasonMissing, setReasonMissing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const confirm = useAsyncAction(async () => {
    const trimmed = text.trim();
    if (reason?.required && trimmed === '') {
      setReasonMissing(true);
      reasonRef.current?.focus();
      return;
    }
    setFailure(null);
    onBusyChange(true);
    try {
      await onConfirm(trimmed);
      onOpenChange(false);
    } catch (error) {
      setFailure(getErrorMessage(error));
    } finally {
      onBusyChange(false);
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
