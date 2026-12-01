import { CircleAlert } from 'lucide-react';
import { createContext, useContext, useId, type ReactNode } from 'react';
import { cn } from './cn.js';

type FieldContextValue = {
  id: string;
  describedBy: string | undefined;
  invalid: boolean;
  required: boolean;
};

const FieldContext = createContext<FieldContextValue | null>(null);

type ControlProps = {
  id?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean | 'true' | 'false' | 'grammar' | 'spelling';
  required?: boolean;
};

/** Joins ids for `aria-describedby`, skipping empty ones. */
export function joinIds(...ids: (string | null | undefined)[]): string | undefined {
  return ids.filter(Boolean).join(' ') || undefined;
}

/** Connects a control to the `Field` around it. Anything the app sets itself is kept. */
export function useFieldControl<Props extends ControlProps>(props: Props): Props {
  const field = useContext(FieldContext);
  if (!field) return props;
  return {
    ...props,
    id: field.id,
    'aria-describedby': joinIds(props['aria-describedby'], field.describedBy),
    'aria-invalid': field.invalid || props['aria-invalid'],
    required: field.required || props.required,
  };
}

export function FieldHint({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p id={id} className="text-sm text-ink-muted">
      {children}
    </p>
  );
}

export function FieldError({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p id={id} className="flex items-start gap-1.5 text-sm font-medium text-danger">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      {children}
    </p>
  );
}

export function RequiredMark() {
  return (
    <span aria-hidden="true" className="ml-0.5 text-danger">
      *
    </span>
  );
}

/** Text every labelled control accepts. */
export type FieldText = {
  label: ReactNode;
  hint?: ReactNode;
  /** When set, the control is marked invalid and this message is read out with it. */
  error?: ReactNode;
};

export type FieldProps = FieldText & {
  required?: boolean;
  /** Adds "(optional)" to the label. */
  optional?: boolean;
  /** Exactly one `Input`, `Textarea`, `Select` or `FilePicker`. */
  children: ReactNode;
  className?: string;
};

/** A label, hint and error around one control. The ids are set up for you. */
export function Field({
  label,
  hint,
  error,
  required = false,
  optional = false,
  children,
  className,
}: FieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <label htmlFor={id} className="text-sm font-medium">
        {label}
        {required && <RequiredMark />}
        {/* The space sits outside the span so screen readers do not run the words together. */}
        {optional && ' '}
        {optional && <span className="font-normal text-ink-muted">(optional)</span>}
      </label>
      {hint && <FieldHint id={hintId}>{hint}</FieldHint>}
      <FieldContext
        value={{
          id,
          describedBy: joinIds(hint ? hintId : null, error ? errorId : null),
          invalid: Boolean(error),
          required,
        }}
      >
        {children}
      </FieldContext>
      {error && <FieldError id={errorId}>{error}</FieldError>}
    </div>
  );
}
