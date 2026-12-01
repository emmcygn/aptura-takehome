import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type FormEvent, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Checkbox, RadioGroup } from './choice.js';
import { Field } from './field.js';
import { FilePicker, type FilePickerProps } from './file-picker.js';
import { Input, Select, Textarea } from './input.js';
import { expectAccessible } from './test/axe.js';

const controls: [name: string, control: ReactElement][] = [
  ['Input', <Input key="i" />],
  ['Textarea', <Textarea key="t" />],
  ['Select', <Select key="s" options={[{ value: 'uk', label: 'United Kingdom' }]} />],
  ['FilePicker', <FilePicker key="f" files={[]} onFilesChange={() => {}} />],
];

describe('Field', () => {
  it.each(controls)('links the label, hint and error to %s', async (_name, control) => {
    render(
      <Field label="Country" hint="Where you work from" error="Choose a country" required>
        {control}
      </Field>,
    );
    const input = screen.getByLabelText(/^Country/);
    expect(input).toHaveAccessibleDescription(/Where you work from.*Choose a country/);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    await expectAccessible();
  });

  it('marks an input as required for screen readers as well as visually', () => {
    render(
      <Field label="Name" required>
        <Input />
      </Field>,
    );
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeRequired();
    expect(screen.getByText('*')).toHaveAttribute('aria-hidden', 'true');
  });

  it('is not invalid or described when there is no error or hint', () => {
    render(
      <Field label="Name" optional>
        <Input />
      </Field>,
    );
    const input = screen.getByRole('textbox', { name: 'Name (optional)' });
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).not.toHaveAttribute('aria-describedby');
  });

  it('keeps a description the app already set', () => {
    render(
      <>
        <Field label="Name" hint="Your full name">
          <Input aria-describedby="extra" />
        </Field>
        <p id="extra">As on your passport</p>
      </>,
    );
    expect(screen.getByLabelText('Name')).toHaveAccessibleDescription(
      'As on your passport Your full name',
    );
  });

  it('gives each field its own ids', () => {
    render(
      <>
        <Field label="First" error="First error">
          <Input />
        </Field>
        <Field label="Second" error="Second error">
          <Input />
        </Field>
      </>,
    );
    expect(screen.getByLabelText('First')).toHaveAccessibleDescription('First error');
    expect(screen.getByLabelText('Second')).toHaveAccessibleDescription('Second error');
  });
});

describe('Select', () => {
  it('offers a placeholder that cannot be chosen again', async () => {
    const onChange = vi.fn();
    render(
      <Field label="Country">
        <Select
          placeholder="Choose a country"
          defaultValue=""
          onChange={(event) => onChange(event.target.value)}
          options={[
            { value: 'uk', label: 'United Kingdom' },
            { value: 'in', label: 'India' },
          ]}
        />
      </Field>,
    );
    expect(screen.getByRole('option', { name: 'Choose a country' })).toBeDisabled();
    await userEvent.selectOptions(screen.getByLabelText('Country'), 'India');
    expect(onChange).toHaveBeenCalledWith('in');
  });
});

describe('Checkbox', () => {
  it('links its label, hint and error, and toggles with the keyboard', async () => {
    const onChange = vi.fn();
    render(
      <Checkbox
        label="I wrote this myself"
        hint="AI drafting is not allowed"
        error="Please confirm"
        onCheckedChange={onChange}
      />,
    );
    const box = screen.getByRole('checkbox', { name: 'I wrote this myself' });
    expect(box).toHaveAccessibleDescription('AI drafting is not allowed Please confirm');
    expect(box).toBeInvalid();
    await userEvent.tab();
    expect(box).toHaveFocus();
    await userEvent.keyboard(' ');
    expect(onChange).toHaveBeenCalledWith(true);
    await expectAccessible();
  });
});

describe('RadioGroup', () => {
  function Example({ onChange }: { onChange: (value: string) => void }) {
    const [value, setValue] = useState<'hour' | 'task' | null>(null);
    return (
      <RadioGroup
        label="Pay type"
        hint="How this role is paid"
        error="Choose a pay type"
        required
        value={value}
        onValueChange={(next) => {
          setValue(next);
          onChange(next);
        }}
        options={[
          { value: 'hour', label: 'Per hour', hint: 'Paid weekly' },
          { value: 'task', label: 'Per task' },
        ]}
      />
    );
  }

  it('links the group label, hint, error and option hints', async () => {
    render(<Example onChange={() => {}} />);
    const group = screen.getByRole('radiogroup', { name: /^Pay type/ });
    expect(group).toHaveAccessibleDescription('How this role is paid Choose a pay type');
    expect(group).toHaveAttribute('aria-invalid', 'true');
    expect(group).toHaveAttribute('aria-required', 'true');
    expect(screen.getByRole('radio', { name: 'Per hour' })).toHaveAccessibleDescription(
      'Paid weekly',
    );
    await expectAccessible();
  });

  it('changes with the arrow keys', async () => {
    const onChange = vi.fn();
    render(<Example onChange={onChange} />);
    await userEvent.click(screen.getByRole('radio', { name: 'Per hour' }));
    await userEvent.keyboard('{ArrowDown}');
    expect(onChange.mock.calls).toEqual([['hour'], ['task']]);
    expect(screen.getByRole('radio', { name: 'Per task' })).toBeChecked();
  });
});

describe('FilePicker', () => {
  const cv = new File(['hello'], 'cv.pdf', { type: 'application/pdf' });
  const letter = new File(['hi'], 'letter.pdf', { type: 'application/pdf' });

  function Example({ multiple = false }: { multiple?: boolean }) {
    const [files, setFiles] = useState<File[]>([]);
    return (
      <Field label="CV">
        <FilePicker files={files} onFilesChange={setFiles} multiple={multiple} />
      </Field>
    );
  }

  it('lists the chosen file with its size, and announces it', async () => {
    render(<Example />);
    await userEvent.upload(screen.getByLabelText(/CV/), cv);
    expect(screen.getByText('cv.pdf')).toBeVisible();
    expect(screen.getByText('5 B')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('1 file chosen: cv.pdf');
    await expectAccessible();
  });

  it('replaces the file when only one is allowed', async () => {
    render(<Example />);
    await userEvent.upload(screen.getByLabelText(/CV/), cv);
    await userEvent.upload(screen.getByLabelText(/CV/), letter);
    expect(screen.queryByText('cv.pdf')).not.toBeInTheDocument();
    expect(screen.getByText('letter.pdf')).toBeVisible();
  });

  it('adds to the list when several are allowed, without repeating a file', async () => {
    render(<Example multiple />);
    await userEvent.upload(screen.getByLabelText(/CV/), cv);
    await userEvent.upload(screen.getByLabelText(/CV/), [cv, letter]);
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('removes a file, moves focus to the picker, and lets the same file be chosen again', async () => {
    render(<Example />);
    const input = screen.getByLabelText(/CV/);
    await userEvent.upload(input, cv);
    await userEvent.click(screen.getByRole('button', { name: 'Remove cv.pdf' }));
    expect(screen.queryByText('cv.pdf')).not.toBeInTheDocument();
    expect(input).toHaveFocus();
    expect(input).toHaveValue('');
    await userEvent.upload(input, cv);
    expect(screen.getByText('cv.pdf')).toBeVisible();
  });
});

describe('FilePicker in a form', () => {
  const cv = new File(['hello'], 'cv.pdf', { type: 'application/pdf' });
  const letter = new File(['hi'], 'letter.pdf', { type: 'application/pdf' });
  let setFiles: (files: File[]) => void = () => {};
  const onReset = vi.fn();

  function Example({
    multiple = false,
    keep = () => true,
    ...props
  }: { multiple?: boolean; keep?: (file: File) => boolean } & Partial<FilePickerProps>) {
    const [files, set] = useState<File[]>([]);
    setFiles = set;
    return (
      <form onReset={onReset}>
        <Field label="CV">
          <FilePicker
            name="cv"
            multiple={multiple}
            files={files}
            onFilesChange={(next) => set(next.filter(keep))}
            {...props}
          />
        </Field>
        <button type="reset">Clear</button>
      </form>
    );
  }
  const getForm = (): HTMLFormElement => {
    const form = document.querySelector('form');
    if (!form) throw new Error('no form');
    return form;
  };
  /** The names shown on screen must always match the names the form would submit. */
  const expectFiles = (names: string[]): void => {
    const shown = screen.queryAllByRole('listitem').map((item) => item.textContent);
    const submitted = new FormData(getForm())
      .getAll('cv')
      .flatMap((entry) => (entry instanceof File && entry.name !== '' ? [entry.name] : []));
    expect(submitted).toEqual(names);
    expect(shown).toHaveLength(names.length);
    names.forEach((name, index) => expect(shown[index]).toContain(name));
  };
  const upload = (files: File | File[]) => userEvent.upload(screen.getByLabelText(/CV/), files);

  it('submits the file that is shown, after choosing, replacing and removing', async () => {
    render(<Example />);
    expectFiles([]);
    await upload(cv);
    expectFiles(['cv.pdf']);
    await upload(letter);
    expectFiles(['letter.pdf']);
    await userEvent.click(screen.getByRole('button', { name: 'Remove letter.pdf' }));
    expectFiles([]);
    await upload(letter);
    expectFiles(['letter.pdf']);
  });

  it('submits several files, once each, even if one is chosen again', async () => {
    render(<Example multiple />);
    await upload([cv, letter]);
    await upload(cv);
    expectFiles(['cv.pdf', 'letter.pdf']);
    await userEvent.click(screen.getByRole('button', { name: 'Remove cv.pdf' }));
    expectFiles(['letter.pdf']);
  });

  it('follows changes made by the parent', async () => {
    render(<Example multiple />);
    act(() => setFiles([letter, cv]));
    expectFiles(['letter.pdf', 'cv.pdf']);
    act(() => setFiles([]));
    expectFiles([]);
  });

  it('does not submit a file the parent rejects', async () => {
    render(<Example multiple keep={(file) => file.name !== 'letter.pdf'} />);
    await upload([cv, letter]);
    expectFiles(['cv.pdf']);
  });

  it.each([
    ['a reset button', () => userEvent.click(screen.getByRole('button', { name: 'Clear' }))],
    ['form.reset()', async () => act(() => getForm().reset())],
  ])('clears both when the form is reset by %s', async (_name, reset) => {
    render(<Example multiple />);
    await upload([cv, letter]);
    await reset();
    expectFiles([]);
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    expectFiles([]);
    await upload(cv);
    expectFiles(['cv.pdf']);
  });

  it('keeps both when the app cancels the reset, or ignores it', async () => {
    onReset.mockImplementationOnce((event: FormEvent) => event.preventDefault());
    const { unmount } = render(<Example />);
    await upload(cv);
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    expectFiles(['cv.pdf']);
    unmount();

    render(<Example files={[letter]} onFilesChange={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    expectFiles(['letter.pdf']);
  });

  it('cancels the pending file resync when the picker unmounts', () => {
    vi.useFakeTimers();
    try {
      const { unmount } = render(<Example files={[cv]} onFilesChange={() => {}} />);
      const before = vi.getTimerCount();
      act(() => getForm().reset());
      expect(vi.getTimerCount()).toBe(before + 1);
      unmount();
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('submits nothing while disabled', () => {
    render(<Example files={[cv]} disabled />);
    expect(new FormData(getForm()).getAll('cv')).toEqual([]);
  });

  it('lets a plain form pass its required check once a file is chosen', async () => {
    render(<Example required />);
    expect(getForm().checkValidity()).toBe(false);
    await upload(cv);
    expect(getForm().checkValidity()).toBe(true);
  });
});
