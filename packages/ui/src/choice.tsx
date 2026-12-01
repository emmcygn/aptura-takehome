import { useId, type ComponentProps, type ReactNode } from 'react';
import { cn } from './cn.js';
import { FieldError, FieldHint, joinIds, RequiredMark, type FieldText } from './field.js';

const choiceStyles =
  'mt-0.5 size-5 shrink-0 accent-accent disabled:cursor-not-allowed aria-invalid:outline-2 aria-invalid:outline-danger focus-visible:outline-focus';

export type CheckboxProps = FieldText &
  Omit<ComponentProps<'input'>, 'type' | 'id' | 'children'> & {
    onCheckedChange?: (checked: boolean) => void;
  };

/** A checkbox with its own label. Do not wrap it in a `Field`. */
export function Checkbox({
  label,
  hint,
  error,
  required,
  onCheckedChange,
  onChange,
  className,
  ...props
}: CheckboxProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;

  return (
    <div className={cn('flex items-start gap-2.5', className)}>
      <input
        {...props}
        id={id}
        type="checkbox"
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={joinIds(
          props['aria-describedby'],
          hint ? hintId : null,
          error ? errorId : null,
        )}
        onChange={(event) => {
          onChange?.(event);
          onCheckedChange?.(event.target.checked);
        }}
        className={choiceStyles}
      />
      <div className="flex flex-col gap-1">
        <label htmlFor={id}>
          {label}
          {required && <RequiredMark />}
        </label>
        {hint && <FieldHint id={hintId}>{hint}</FieldHint>}
        {error && <FieldError id={errorId}>{error}</FieldError>}
      </div>
    </div>
  );
}

export type RadioOption<Value extends string> = {
  value: Value;
  label: ReactNode;
  hint?: ReactNode;
  disabled?: boolean;
};

export type RadioGroupProps<Value extends string> = FieldText & {
  options: readonly RadioOption<Value>[];
  /** Null means nothing is chosen yet. */
  value: Value | null;
  onValueChange: (value: Value) => void;
  required?: boolean;
  /** The name used in `FormData`. One is generated if you leave it out. */
  name?: string;
  className?: string;
};

/** A labelled set of radio buttons. Do not wrap it in a `Field`. */
export function RadioGroup<Value extends string>({
  label,
  hint,
  error,
  options,
  value,
  onValueChange,
  required = false,
  name,
  className,
}: RadioGroupProps<Value>) {
  const id = useId();
  const labelId = `${id}-label`;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;

  return (
    <div
      role="radiogroup"
      aria-labelledby={labelId}
      aria-describedby={joinIds(hint ? hintId : null, error ? errorId : null)}
      aria-invalid={error ? true : undefined}
      aria-required={required || undefined}
      className={cn('flex flex-col gap-2', className)}
    >
      <div id={labelId} className="text-sm font-medium">
        {label}
        {required && <RequiredMark />}
      </div>
      {hint && <FieldHint id={hintId}>{hint}</FieldHint>}
      {options.map((option) => {
        const optionId = `${id}-option-${option.value}`;
        const optionHintId = `${optionId}-hint`;
        return (
          <div key={option.value} className="flex items-start gap-2.5">
            <input
              type="radio"
              id={optionId}
              name={name ?? id}
              value={option.value}
              checked={option.value === value}
              disabled={option.disabled}
              aria-describedby={option.hint ? optionHintId : undefined}
              onChange={() => onValueChange(option.value)}
              className={choiceStyles}
            />
            <div className="flex flex-col">
              <label htmlFor={optionId}>{option.label}</label>
              {option.hint && <FieldHint id={optionHintId}>{option.hint}</FieldHint>}
            </div>
          </div>
        );
      })}
      {error && <FieldError id={errorId}>{error}</FieldError>}
    </div>
  );
}
