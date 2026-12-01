import { FileText, Upload, X } from 'lucide-react';
import { useId, useRef, type ComponentProps } from 'react';
import { IconButton } from './button.js';
import { cn } from './cn.js';
import { useFieldControl } from './field.js';
import { formatFileSize } from './format.js';

export type FilePickerProps = Omit<
  ComponentProps<'input'>,
  'type' | 'value' | 'defaultValue' | 'onChange' | 'children' | 'ref'
> & {
  files: readonly File[];
  onFilesChange: (files: File[]) => void;
  /** Text on the button. Defaults to "Choose file" or "Choose files". */
  buttonLabel?: string;
};

const fileKey = (file: File): string => `${file.name}:${file.size}:${file.lastModified}`;

/**
 * Chooses files; it does not upload or check them. `accept` only filters the file dialog, so still
 * check type and size yourself, and pass any problem to the surrounding `Field`'s `error`.
 * With `multiple`, new files are added to the list. Otherwise a new file replaces the old one.
 */
export function FilePicker({
  files,
  onFilesChange,
  multiple = false,
  buttonLabel = multiple ? 'Choose files' : 'Choose file',
  disabled,
  className,
  ...props
}: FilePickerProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const generatedId = useId();
  const control = useFieldControl({ id: generatedId, ...props });

  const add = (chosen: File[]): void => {
    if (chosen.length === 0) return;
    const all = multiple ? [...files, ...chosen] : chosen.slice(0, 1);
    onFilesChange([...new Map(all.map((file) => [fileKey(file), file])).values()]);
  };

  const remove = (file: File): void => {
    onFilesChange(files.filter((other) => other !== file));
    // The Remove button is about to disappear, so move focus somewhere sensible first.
    inputRef.current?.focus();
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
        {/* The real input stays in the page for keyboards and screen readers; the label is the visible button. */}
        <input
          {...control}
          ref={inputRef}
          type="file"
          multiple={multiple}
          disabled={disabled}
          className="peer sr-only"
          onChange={(event) => {
            const chosen = [...(event.target.files ?? [])];
            // Clear it, so choosing the same file again still counts as a change.
            event.target.value = '';
            add(chosen);
          }}
        />
        <label
          htmlFor={control.id}
          className={cn(
            'inline-flex h-control cursor-pointer items-center gap-2 rounded-md border border-control bg-canvas px-control-x text-ui font-medium hover:bg-hover',
            'peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-focus',
            'peer-disabled:cursor-not-allowed peer-disabled:border-line peer-disabled:bg-hover peer-disabled:text-ink-muted',
            'peer-aria-invalid:border-danger',
          )}
        >
          <Upload aria-hidden="true" className="size-4" />
          {buttonLabel}
        </label>
      </div>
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
