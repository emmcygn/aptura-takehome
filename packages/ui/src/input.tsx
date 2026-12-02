import { ChevronDown } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from './cn.js';
import { useFieldControl } from './field.js';

const controlStyles = [
  'w-full min-w-0 rounded-md border border-control bg-canvas px-3 text-ui text-ink transition-colors duration-150 placeholder:text-ink-muted hover:border-ink',
  'aria-invalid:border-danger aria-invalid:ring-1 aria-invalid:ring-danger',
  'disabled:cursor-not-allowed disabled:border-line disabled:bg-hover disabled:text-ink-muted',
];

/** A one-line text input. Put it in a `Field`, or give it an `aria-label`. */
export function Input({ className, type = 'text', ...props }: ComponentProps<'input'>) {
  return (
    <input
      type={type}
      {...useFieldControl(props)}
      className={cn(controlStyles, 'h-control', className)}
    />
  );
}

export function Textarea({ className, rows = 4, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      rows={rows}
      {...useFieldControl(props)}
      className={cn(controlStyles, 'py-2', className)}
    />
  );
}

export type SelectOption = { value: string; label: string; disabled?: boolean };

export type SelectProps = Omit<ComponentProps<'select'>, 'children' | 'multiple'> & {
  options: readonly SelectOption[];
  /** Shown while the value is an empty string. It cannot be chosen again. */
  placeholder?: string;
};

/** The browser's own select, which works well with keyboards, screen readers and phones. */
export function Select({ options, placeholder, className, ...props }: SelectProps) {
  return (
    <span className={cn('relative block w-full', className)}>
      <select
        {...useFieldControl(props)}
        className={cn(controlStyles, 'h-control appearance-none pr-9')}
      >
        {placeholder !== undefined && (
          <option value="" disabled>
            {placeholder}
          </option>
        )}
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-ink-muted"
      />
    </span>
  );
}
