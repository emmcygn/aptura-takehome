import { useId, type ReactNode } from 'react';
import { cn } from './cn.js';

export type CardProps = {
  /** With a title, the card is a labelled section. Without one, it is a plain box. */
  title?: ReactNode;
  headingLevel?: 2 | 3;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
};

export function Card({
  title,
  headingLevel = 2,
  description,
  actions,
  children,
  footer,
  className,
}: CardProps) {
  const titleId = useId();
  const Container = title ? 'section' : 'div';
  const Heading = `h${headingLevel}` as const;

  return (
    <Container
      aria-labelledby={title ? titleId : undefined}
      className={cn('min-w-0 rounded-xl border border-line bg-canvas', className)}
    >
      {(title || description || actions) && (
        <div className="flex flex-wrap items-start justify-between gap-3 p-card pb-0">
          <div className="flex min-w-0 flex-col gap-1">
            {title && (
              <Heading
                id={titleId}
                className="font-heading text-[1.5rem] leading-tight tracking-[-0.01em] text-ink"
              >
                {title}
              </Heading>
            )}
            {description && <p className="max-w-prose text-ink-muted">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
        </div>
      )}
      <div className="p-card">{children}</div>
      {footer && (
        <div className="flex flex-wrap items-center gap-2 rounded-b-xl border-t border-line bg-subtle px-card py-3">
          {footer}
        </div>
      )}
    </Container>
  );
}
