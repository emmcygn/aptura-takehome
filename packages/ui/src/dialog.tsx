import { X } from 'lucide-react';
import { Dialog as RadixDialog } from 'radix-ui';
import type { ReactNode } from 'react';
import { IconButton } from './button.js';
import { cn } from './cn.js';
import { useDensity } from './density.js';
import { useReturnFocus } from './use-return-focus.js';

export const overlayStyles = 'fixed inset-0 z-40 bg-ink/30 motion-safe:animate-fade';
export const dialogStyles =
  'fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-line bg-canvas text-ui text-ink shadow-lift outline-none';

export type DialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  /** Usually the buttons. Stays visible while long content scrolls. */
  footer?: ReactNode;
  className?: string;
};

/**
 * A dialog you open from state. It handles focus, Escape and returning focus when it closes.
 * For "are you sure?" questions, use `ConfirmDialog`.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  className,
}: DialogProps) {
  const density = useDensity();
  const focus = useReturnFocus();

  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className={overlayStyles} />
        <RadixDialog.Content
          data-density={density}
          className={cn(dialogStyles, className)}
          onOpenAutoFocus={focus.remember}
          onCloseAutoFocus={focus.restore}
          // Radix warns about a missing description unless this is explicitly undefined.
          {...(description ? {} : { 'aria-describedby': undefined })}
        >
          <div className="flex flex-col gap-1 p-card pr-16 pb-0">
            <RadixDialog.Title className="font-heading text-[1.75rem] leading-tight tracking-[-0.01em]">
              {title}
            </RadixDialog.Title>
            {description && (
              <RadixDialog.Description className="text-ink-muted">
                {description}
              </RadixDialog.Description>
            )}
          </div>
          <div className="min-h-0 overflow-y-auto p-card">{children}</div>
          {footer && (
            <div className="flex flex-wrap justify-end gap-2 rounded-b-xl border-t border-line bg-subtle px-card py-3">
              {footer}
            </div>
          )}
          {/* Last in the HTML, so the dialog opens with focus on its first field, not on Close. */}
          <RadixDialog.Close asChild>
            <IconButton label="Close" className="absolute top-2 right-2">
              <X aria-hidden="true" />
            </IconButton>
          </RadixDialog.Close>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
