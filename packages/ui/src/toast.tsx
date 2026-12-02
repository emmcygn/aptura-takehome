import { CircleCheck, CircleX, Info, X, type LucideIcon } from 'lucide-react';
import { Toast as RadixToast } from 'radix-ui';
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { IconButton } from './button.js';
import { cn } from './cn.js';
import { useDensity } from './density.js';

export type ToastTone = 'success' | 'info' | 'danger';
export type ToastMessage = {
  title: string;
  description?: string;
  /** Defaults to `success`. */
  tone?: ToastTone;
};

const TONES: Record<ToastTone, { icon: LucideIcon; className: string }> = {
  success: { icon: CircleCheck, className: 'text-accent' },
  info: { icon: Info, className: 'text-info' },
  danger: { icon: CircleX, className: 'text-danger' },
};

const ToastContext = createContext<((message: ToastMessage) => void) | null>(null);

/**
 * `const toast = useToast(); toast({ title: 'Saved' })`. `danger` messages stay until dismissed;
 * others close after six seconds. Put errors people must fix on the page instead.
 */
export function useToast(): (message: ToastMessage) => void {
  const show = useContext(ToastContext);
  if (!show) throw new Error('useToast must be used inside UiProvider');
  return show;
}

/** Used by `UiProvider`; apps do not need it directly. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const density = useDensity();
  const nextId = useRef(0);
  const [toasts, setToasts] = useState<(ToastMessage & { id: number })[]>([]);

  const show = useCallback((message: ToastMessage) => {
    nextId.current += 1;
    const id = nextId.current;
    setToasts((current) => [...current, { ...message, id }]);
  }, []);

  return (
    <ToastContext value={show}>
      <RadixToast.Provider duration={6_000} label="Message">
        {children}
        {toasts.map(({ id, title, description, tone = 'success' }) => {
          const { icon: Icon, className } = TONES[tone];
          return (
            <RadixToast.Root
              key={id}
              data-density={density}
              duration={tone === 'danger' ? Infinity : undefined}
              onOpenChange={(open) => {
                if (!open) setToasts((current) => current.filter((toast) => toast.id !== id));
              }}
              className="flex items-start gap-3 rounded-lg border border-line bg-canvas p-3 text-ui text-ink shadow-lift"
            >
              <Icon aria-hidden="true" className={cn('mt-0.5 size-5 shrink-0', className)} />
              <div className="min-w-0 flex-1">
                <RadixToast.Title className="font-medium">{title}</RadixToast.Title>
                {description && (
                  <RadixToast.Description className="text-ink-muted">
                    {description}
                  </RadixToast.Description>
                )}
              </div>
              <RadixToast.Close asChild>
                <IconButton label="Dismiss" className="-my-1.5 -mr-1">
                  <X aria-hidden="true" />
                </IconButton>
              </RadixToast.Close>
            </RadixToast.Root>
          );
        })}
        <RadixToast.Viewport
          label="Messages ({hotkey})"
          className="fixed right-4 bottom-4 z-60 flex w-[calc(100%-2rem)] max-w-sm flex-col gap-2"
        />
      </RadixToast.Provider>
    </ToastContext>
  );
}
