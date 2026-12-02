import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from './cn.js';

export type ActionRowProps = HTMLAttributes<HTMLDivElement> & {
  children: ReactNode;
  /** `end` pushes the buttons to the right, as dialog footers do. */
  align?: 'start' | 'end' | 'between';
};

/**
 * Buttons that act on the same thing, side by side with one gap. Put the main action last, as
 * dialogs do. Below 30rem (about 480px) they stack full width, so each is an easy tap target.
 */
export function ActionRow({ children, align = 'start', className, ...props }: ActionRowProps) {
  return (
    <div
      data-action-row=""
      {...props}
      className={cn(
        'flex flex-wrap items-center gap-2 empty:hidden max-[30rem]:flex-col max-[30rem]:items-stretch',
        align === 'end' && 'justify-end',
        align === 'between' && 'justify-between',
        className,
      )}
    >
      {children}
    </div>
  );
}
