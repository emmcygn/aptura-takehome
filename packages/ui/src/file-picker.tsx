import { FileText, Upload, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useReducer, useRef, type ComponentProps } from 'react';
import { IconButton } from './button.js';
import { cn } from './cn.js';
import { useFieldControl } from './field.js';
import { formatFileSize } from './format.js';

export type FilePickerProps = Omit<
  ComponentProps<'input'>,
  'type' | 'value' | 'defaultValue' | 'onChange' | 'children' | 'ref'
> & {
  /** The chosen files. These are the files shown, and the files submitted under `name`. */
  files: readonly File[];
  /** Also called with an empty list when the form is reset. */
  onFilesChange: (files: File[]) => void;
  /** Text on the button. Defaults to "Choose file" or "Choose files". */
  buttonLabel?: string;
};

const fileKey = (file: File): string => `${file.name}:${file.size}:${file.lastModified}`;

/**
 * Chooses files; it does not upload or check them. `accept` only filters the file dialog, so still
 * check type and size yourself, and pass any problem to the surrounding `Field`'s `error`.
 * With `multiple`, new files are added to the list. Otherwise a new file replaces the old one.
 *
 * It uses two inputs. The first opens the file dialog, and is emptied after each choice so the same
 * file can be chosen again. The second is hidden and holds exactly `files`, for the form to submit.
 */
export function FilePicker({
  files,
  onFilesChange,
  multiple = false,
  buttonLabel = multiple ? 'Choose files' : 'Choose file',
  name,
  form,
  disabled,
  className,
  ...props
}: FilePickerProps) {
  const chooserRef = useRef<HTMLInputElement>(null);
  const submittedRef = useRef<HTMLInputElement>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [, copyFilesAgain] = useReducer((count: number) => count + 1, 0);
  const generatedId = useId();
  const { required, ...control } = useFieldControl({ id: generatedId, ...props });

  // Runs after every render, so the hidden input always matches what is on screen.
  useLayoutEffect(() => {
    const input = submittedRef.current;
    if (!input) return;
    const held = [...(input.files ?? [])];
    if (held.length === files.length && held.every((file, index) => file === files[index])) return;
    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(file);
    input.files = transfer.files;
  });

  useLayoutEffect(() => () => clearTimeout(resetTimer.current), []);

  // A reset empties the hidden input, so empty the list too. Listening on the window handles
  // document forms after the app's own handlers have had a chance to cancel the reset.
  useEffect(() => {
    const onReset = (event: Event): void => {
      if (event.defaultPrevented || event.target !== chooserRef.current?.form) return;
      // The browser resets inputs after this event. If the app kept its files, put them back.
      clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(copyFilesAgain, 0);
      if (files.length > 0) onFilesChange([]);
    };
    window.addEventListener('reset', onReset);
    return () => window.removeEventListener('reset', onReset);
  });

  const add = (chosen: File[]): void => {
    if (chosen.length === 0) return;
    const all = multiple ? [...files, ...chosen] : chosen.slice(0, 1);
    onFilesChange([...new Map(all.map((file) => [fileKey(file), file])).values()]);
  };

  const remove = (file: File): void => {
    onFilesChange(files.filter((other) => other !== file));
    // The Remove button is about to disappear, so move focus somewhere sensible first.
    chooserRef.current?.focus();
  };

  const summary =
    files.length === 0
      ? 'No file chosen'
      : `${files.length} ${files.length === 1 ? 'file' : 'files'} chosen: ${files
          .map((file) => file.name)
          .join(', ')}`;

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <div className="relative w-fit">
        {/* This input stays available to keyboards and screen readers; the label is the visible button. */}
        <input
          {...control}
          ref={chooserRef}
          type="file"
          form={form}
          multiple={multiple}
          disabled={disabled}
          // This input is always empty, so it can only be required until there is a file.
          required={required && files.length === 0}
          aria-required={required || undefined}
          className="peer sr-only"
          onChange={(event) => {
            const chosen = [...(event.target.files ?? [])];
            event.target.value = '';
            add(chosen);
          }}
        />
        <label
          htmlFor={control.id}
          className={cn(
            'inline-flex h-control cursor-pointer items-center gap-2 rounded-md border border-control bg-canvas px-control-x text-button font-medium transition-colors duration-150 hover:border-ink hover:bg-hover',
            'peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-focus',
            'peer-disabled:cursor-not-allowed peer-disabled:border-line peer-disabled:bg-hover peer-disabled:text-ink-muted',
            'peer-aria-invalid:border-danger',
          )}
        >
          <Upload aria-hidden="true" className="size-4" />
          {buttonLabel}
        </label>
      </div>
      {name !== undefined && (
        <input
          ref={submittedRef}
          type="file"
          hidden
          multiple
          name={name}
          form={form}
          disabled={disabled}
        />
      )}
      <p role="status" className="sr-only">
        {summary}
      </p>
      {files.length > 0 && (
        <ul className="flex flex-col gap-2">
          {files.map((file) => (
            <li
              key={fileKey(file)}
              className="flex items-center gap-2 rounded-md border border-line py-1 pr-1 pl-3 text-sm"
            >
              <FileText aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
              <span className="min-w-0 truncate">{file.name}</span>
              <span className="shrink-0 text-ink-muted">{formatFileSize(file.size)}</span>
              <IconButton
                label={`Remove ${file.name}`}
                disabled={disabled}
                onClick={() => remove(file)}
                className="ml-auto"
              >
                <X aria-hidden="true" />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
