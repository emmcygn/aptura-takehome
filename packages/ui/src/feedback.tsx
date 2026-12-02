import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from './button.js';
import { cn } from './cn.js';

// Left-aligned and quiet, like the rest of the page. The words explain what to do next.
const messageStyles =
  'flex flex-col items-start gap-1.5 rounded-xl border border-dashed border-line px-card py-8';

export type EmptyStateProps = {
  title: string;
  /** Say why it is empty, or what will appear here. */
  description?: ReactNode;
  /** A next step, such as a `ButtonLink`. */
  action?: ReactNode;
  icon?: ReactNode;
  /** Use `p` where a heading would not fit the page outline, such as inside a table. */
  titleAs?: 'h2' | 'h3' | 'p';
  className?: string;
};

export function EmptyState({
  title,
  description,
  action,
  icon,
  titleAs: Title = 'h2',
  className,
}: EmptyStateProps) {
  return (
    <div className={cn(messageStyles, className)}>
      {icon && (
        <div aria-hidden="true" className="mb-1 text-brand-grey [&_svg]:size-5">
          {icon}
        </div>
      )}
      <Title className="font-medium text-ink">{title}</Title>
      {description && <p className="max-w-prose text-ink-muted">{description}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export type ErrorStateProps = {
  title?: string;
  /** Say what failed, in plain words. Do not show raw error messages. */
  message: ReactNode;
  /** If this returns a promise, the button shows progress until it settles. */
  onRetry?: () => unknown;
  className?: string;
};

export function ErrorState({
  title = 'Something went wrong',
  message,
  onRetry,
  className,
}: ErrorStateProps) {
  return (
    <div role="alert" className={cn(messageStyles, 'border-solid border-danger-tint', className)}>
      <p className="flex items-center gap-2 font-medium text-ink">
        <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-danger" />
        {title}
      </p>
      <p className="max-w-prose text-ink-muted">{message}</p>
      {onRetry && (
        <Button className="mt-2" onClick={() => onRetry()}>
          Try again
        </Button>
      )}
    </div>
  );
}

/** One grey placeholder shape. Set its size with `className`. */
export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('h-3.5 rounded-sm bg-hover motion-safe:animate-pulse', className)} />;
}

export function TextSkeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="flex flex-col gap-2">
      {Array.from({ length: lines }, (_, index) => (
        <Skeleton key={index} className={index === lines - 1 && lines > 1 ? 'w-2/3' : 'w-full'} />
      ))}
    </div>
  );
}

export function CardSkeleton() {
  return (
    <div className="flex flex-col gap-4 rounded-xl border border-line p-card">
      <Skeleton className="h-5 w-1/3" />
      <TextSkeleton />
    </div>
  );
}

export type LoadingProps = {
  /** Shown above the skeletons and read out by screen readers, such as "Loading jobs". */
  label: string;
  /** The skeletons to show. */
  children: ReactNode;
  className?: string;
};

/**
 * Wrap skeletons in this, so screen readers hear one message instead of empty shapes. The message
 * is also visible, because skeletons are too pale to be the only sign that something is loading.
 */
export function Loading({ label, children, className }: LoadingProps) {
  return (
    <div role="status">
      <p className="mb-3 text-[0.8125rem] text-ink-muted">{label}</p>
      <div aria-hidden="true" className={cn('flex flex-col gap-stack', className)}>
        {children}
      </div>
    </div>
  );
}
