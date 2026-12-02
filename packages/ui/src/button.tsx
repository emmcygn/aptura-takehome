import { cva, type VariantProps } from 'class-variance-authority';
import { LoaderCircle } from 'lucide-react';
import { useContext, type ComponentProps, type MouseEvent, type ReactNode } from 'react';
import { cn } from './cn.js';
import { FormPendingContext, isSubmitting } from './form.js';
import { BaseLink, type LinkProps } from './link.js';
import { useAsyncAction } from './use-async-action.js';

const buttonStyles = cva(
  [
    'inline-flex shrink-0 items-center justify-center gap-2 rounded-md border border-transparent font-medium whitespace-nowrap transition-[background-color,border-color,color,opacity] duration-150',
    'disabled:cursor-not-allowed disabled:border-line disabled:bg-hover disabled:text-ink-muted',
    'aria-disabled:cursor-not-allowed [&_svg]:size-4 [&_svg]:shrink-0',
  ],
  {
    variants: {
      variant: {
        // Solid black, as on aptura.ai. Colour is kept for meaning, not for the main action.
        primary: 'bg-ink text-on-fill hover:bg-ink/85',
        secondary: 'border-control bg-canvas text-ink hover:border-ink hover:bg-hover',
        ghost: 'text-ink hover:bg-hover',
        danger: 'bg-danger text-on-fill hover:bg-danger-hover',
      },
      size: {
        md: 'h-control px-control-x text-button',
        sm: 'h-8 px-2.5 text-[0.8125rem] pointer-coarse:h-11',
        icon: 'size-control',
      },
    },
    defaultVariants: { variant: 'secondary', size: 'md' },
  },
);

type ButtonStyle = {
  variant?: NonNullable<VariantProps<typeof buttonStyles>['variant']>;
  size?: 'md' | 'sm';
};

export type ButtonProps = Omit<ComponentProps<'button'>, 'onClick'> &
  ButtonStyle & {
    /** If this returns a promise, the button shows loading and blocks clicks until it settles. */
    onClick?: (event: MouseEvent<HTMLButtonElement>) => unknown;
    /** Turn loading on yourself, for example from a mutation's pending flag. */
    loading?: boolean;
    /** Replaces the text while loading, such as "Saving…". */
    loadingLabel?: string;
    icon?: ReactNode;
  };

/**
 * The main button. While loading it uses `aria-disabled` rather than `disabled`, because a disabled
 * button loses keyboard focus. Clicks, and Enter in a form field, are blocked either way.
 * A submit button inside `Form` shows that form's progress automatically.
 */
export function Button({
  variant,
  size,
  loading = false,
  loadingLabel,
  icon,
  type = 'button',
  onClick,
  className,
  children,
  ...props
}: ButtonProps) {
  const formPending = useContext(FormPendingContext);
  const action = useAsyncAction(onClick);
  const busy = loading || action.pending || (type === 'submit' && formPending);
  const blocked = busy || props['aria-disabled'] === true || props['aria-disabled'] === 'true';

  return (
    <button
      {...props}
      type={type}
      aria-disabled={blocked || undefined}
      aria-busy={busy || undefined}
      className={cn(buttonStyles({ variant, size }), className)}
      onClick={(event) => {
        // Two clicks can arrive before React re-renders, so `blocked` alone is not enough. The
        // second click must also be cancelled, or the browser would still submit the form.
        const repeat =
          blocked ||
          (type === 'submit' && isSubmitting(event.currentTarget.form)) ||
          !action.run(event);
        if (repeat) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      {busy ? <LoaderCircle aria-hidden="true" className="motion-safe:animate-spin" /> : icon}
      {busy && loadingLabel ? loadingLabel : children}
    </button>
  );
}

export type ButtonLinkProps = LinkProps & ButtonStyle & { icon?: ReactNode };

/** Looks like a button, but goes to another page. */
export function ButtonLink({
  variant,
  size,
  icon,
  className,
  children,
  ...props
}: ButtonLinkProps) {
  return (
    <BaseLink {...props} className={cn(buttonStyles({ variant, size }), className)}>
      {icon}
      {children}
    </BaseLink>
  );
}

export type IconButtonProps = Omit<ComponentProps<'button'>, 'aria-label'> & {
  /** Read out by screen readers, because the button has no visible text. */
  label: string;
};

/** A square button containing only an icon. */
export function IconButton({
  label,
  type = 'button',
  className,
  children,
  ...props
}: IconButtonProps) {
  return (
    <button
      {...props}
      type={type}
      aria-label={label}
      className={cn(buttonStyles({ variant: 'ghost', size: 'icon' }), className)}
    >
      {children}
    </button>
  );
}
