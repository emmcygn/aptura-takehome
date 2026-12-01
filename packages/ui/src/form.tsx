import { createContext, type ComponentProps } from 'react';
import { cn } from './cn.js';
import { useAsyncAction } from './use-async-action.js';

/** True while the surrounding `Form` is submitting. */
export const FormPendingContext = createContext(false);

export type FormProps = Omit<ComponentProps<'form'>, 'onSubmit' | 'action'> & {
  /** Return a promise to block further submits, and show progress on the submit button. */
  onSubmit: (data: FormData) => unknown;
};

/**
 * A form that cannot be submitted twice at once. Browser validation pop-ups are off: validate in
 * the app, and pass messages to each field's `error`.
 */
export function Form({ onSubmit, className, children, ...props }: FormProps) {
  const submit = useAsyncAction(onSubmit);
  return (
    <form
      {...props}
      noValidate
      className={cn('flex flex-col gap-stack', className)}
      onSubmit={(event) => {
        event.preventDefault();
        submit.run(new FormData(event.currentTarget));
      }}
    >
      <FormPendingContext value={submit.pending}>{children}</FormPendingContext>
    </form>
  );
}
