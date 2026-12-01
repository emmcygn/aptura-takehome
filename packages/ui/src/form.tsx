import { createContext, type ComponentProps } from 'react';
import { cn } from './cn.js';
import { isPromiseLike, useAsyncAction } from './use-async-action.js';
import { useFocusFirstInvalid } from './use-focus-first-invalid.js';

/** True while the surrounding `Form` is submitting. */
export const FormPendingContext = createContext(false);

// Updated straight away, unlike React state. It also covers buttons outside the form's element that
// are linked to it with the `form` attribute.
const submittingForms = new WeakSet<HTMLFormElement>();

/** True while this `Form` is submitting, even before React has re-rendered. */
export function isSubmitting(form: HTMLFormElement | null): boolean {
  return form !== null && submittingForms.has(form);
}

export type FormProps = Omit<ComponentProps<'form'>, 'onSubmit' | 'action'> & {
  /**
   * Return a promise to block further submits until it settles, and to show progress on the submit
   * button. Returning nothing, such as when validation fails, leaves the form ready to submit.
   */
  onSubmit: (data: FormData) => unknown;
};

/**
 * A form that cannot be submitted twice at once. Browser validation pop-ups are off: validate in
 * the app, and pass messages to each field's `error`. After a failed submit, focus moves to the
 * first field with an error. For server errors, set them before the promise settles or just after.
 */
export function Form({ onSubmit, className, children, ...props }: FormProps) {
  const invalidFocus = useFocusFirstInvalid();

  const submit = useAsyncAction((form: HTMLFormElement) => {
    const attempt = invalidFocus.start(form);
    const result = onSubmit(new FormData(form));
    if (!isPromiseLike(result)) {
      invalidFocus.finish(attempt);
      return undefined;
    }
    submittingForms.add(form);
    return Promise.resolve(result).finally(() => {
      submittingForms.delete(form);
      invalidFocus.finish(attempt);
    });
  });

  return (
    <form
      {...props}
      noValidate
      className={cn('flex flex-col gap-stack', className)}
      onSubmit={(event) => {
        // React also sends submits from forms in dialogs opened inside this one.
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        // Covers submits that skip the button, such as requestSubmit().
        if (!submit.run(event.currentTarget)) event.stopPropagation();
      }}
    >
      <FormPendingContext value={submit.pending}>{children}</FormPendingContext>
    </form>
  );
}
