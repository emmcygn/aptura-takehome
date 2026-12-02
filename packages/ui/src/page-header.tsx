import { ArrowLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { BaseLink } from './link.js';

export type PageHeaderProps = {
  /** The page's only `h1`. */
  title: ReactNode;
  description?: ReactNode;
  /** A link to the page above this one. */
  back?: { label: string; href: string };
  /** Shown under the title, such as a status badge. */
  meta?: ReactNode;
  actions?: ReactNode;
};

export function PageHeader({ title, description, back, meta, actions }: PageHeaderProps) {
  return (
    <div className="flex flex-col gap-4 border-b border-line pb-6">
      {back && (
        <BaseLink
          href={back.href}
          className="inline-flex w-fit items-center gap-1.5 rounded-sm py-1 text-[0.8125rem] text-ink-muted transition-colors hover:text-ink"
        >
          <ArrowLeft aria-hidden="true" className="size-3.5" />
          {back.label}
        </BaseLink>
      )}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-3">
          <h1 className="font-heading text-title font-normal text-balance wrap-anywhere">
            {title}
          </h1>
          {description && <p className="max-w-prose text-ink-muted">{description}</p>}
          {meta && <div className="flex flex-wrap items-center gap-2">{meta}</div>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
    </div>
  );
}
