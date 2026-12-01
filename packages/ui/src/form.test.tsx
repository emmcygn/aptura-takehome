import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type FormEvent } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Button } from './button.js';
import { Checkbox, RadioGroup } from './choice.js';
import { Field } from './field.js';
import { Form, type FormProps } from './form.js';
import { Input } from './input.js';
import { deferred } from './test/deferred.js';
import { collectRejections } from './test/expect-rejection.js';

function getForm(): HTMLFormElement {
  const form = document.querySelector('form');
  if (!form) throw new Error('no form');
  return form;
}

/** Counts the browser's own submit events, not calls to our handlers. */
function countSubmitEvents(): () => number {
  let count = 0;
  getForm().addEventListener('submit', () => {
    count += 1;
  });
  return () => count;
}

describe('double submits', () => {
  it('sends one submit event from a plain form whose button is busy', async () => {
    const work = deferred();
    const onClick = vi.fn(() => work.promise);
    const onSubmit = vi.fn((event: FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Button type="submit" onClick={onClick}>
          Save
        </Button>
      </form>,
    );
    const submits = countSubmitEvents();
    const button = screen.getByRole('button');
    act(() => {
      button.click();
      button.click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(submits()).toBe(1);

    await act(async () => work.resolve());
    await userEvent.click(button);
    expect(submits()).toBe(2);
  });

  it.each([
    ['inside the form', (form: string) => ({ inside: true, form })],
    ['outside it, linked with the form attribute', (form: string) => ({ inside: false, form })],
  ])('sends one submit event when the button is %s', async (_name, place) => {
    const { inside, form } = place('details');
    const work = deferred();
    const onSubmit = vi.fn(() => work.promise);
    const button = (
      <Button type="submit" form={form}>
        Save
      </Button>
    );
    render(
      <>
        <Form id="details" onSubmit={onSubmit}>
          {inside && button}
        </Form>
        {!inside && button}
      </>,
    );
    const submits = countSubmitEvents();
    act(() => {
      screen.getByRole('button').click();
      screen.getByRole('button').click();
    });
    expect(submits()).toBe(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await act(async () => work.resolve());
  });

  it('while saving, ignores Enter and requestSubmit, and hides the repeat from outer handlers', async () => {
    const work = deferred();
    const onSubmit = vi.fn(() => work.promise);
    const outer = vi.fn();
    render(
      <div onSubmit={outer}>
        <Form onSubmit={onSubmit}>
          <Input aria-label="Name" />
          <Button type="submit">Save</Button>
        </Form>
      </div>,
    );
    await userEvent.type(screen.getByLabelText('Name'), 'Ada{Enter}');
    await userEvent.keyboard('{Enter}');
    act(() => {
      getForm().requestSubmit();
      getForm().requestSubmit();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(outer).toHaveBeenCalledTimes(1);

    await act(async () => work.resolve());
    act(() => getForm().requestSubmit());
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it('can be submitted again after a save fails, without hiding the error', async () => {
    const onSubmit = vi.fn(() => Promise.reject(new Error('offline')));
    render(
      <Form onSubmit={onSubmit}>
        <Button type="submit">Save</Button>
      </Form>,
    );
    const errors = await collectRejections(async () => {
      await userEvent.click(screen.getByRole('button'));
      await waitFor(() => expect(screen.getByRole('button')).not.toHaveAttribute('aria-busy'));
      await userEvent.click(screen.getByRole('button'));
    });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(errors).toEqual([new Error('offline'), new Error('offline')]);
  });

  it('stays unlocked after validation fails without saving', async () => {
    const onSubmit = vi.fn();
    render(
      <Form onSubmit={onSubmit}>
        <Button type="submit">Save</Button>
      </Form>,
    );
    await userEvent.click(screen.getByRole('button'));
    await userEvent.click(screen.getByRole('button'));
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button')).not.toHaveAttribute('aria-disabled');
  });

  it('also locks for promise-like values, such as those from query libraries', () => {
    const onSubmit = vi.fn(() => ({ then: () => undefined }));
    render(
      <Form onSubmit={onSubmit}>
        <Button type="submit">Save</Button>
      </Form>,
    );
    act(() => {
      screen.getByRole('button').click();
      screen.getByRole('button').click();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button')).toHaveAttribute('aria-busy', 'true');
  });
});

describe('focus after a failed submit', () => {
  type Errors = { name?: string; pay?: string; agree?: string };
  let setErrors: (errors: Errors) => void = () => {};

  function Example({ onSubmit }: Pick<FormProps, 'onSubmit'>) {
    const [errors, set] = useState<Errors>({});
    setErrors = set;
    return (
      <Form onSubmit={onSubmit}>
        <Field label="Name" error={errors.name}>
          <Input />
        </Field>
        <Field label="Notes">
          <Input />
        </Field>
        <RadioGroup
          label="Pay"
          error={errors.pay}
          value={null}
          onValueChange={() => {}}
          options={[
            { value: 'hour', label: 'Per hour', disabled: true },
            { value: 'task', label: 'Per task' },
          ]}
        />
        <Checkbox label="I agree" error={errors.agree} />
        <Button type="submit">Save</Button>
      </Form>
    );
  }
  const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));

  it('goes to the first invalid field on the page, not the first one in the errors', async () => {
    render(
      <Example onSubmit={() => setErrors({ agree: 'Agree', pay: 'Choose', name: 'Enter' })} />,
    );
    await save();
    const name = screen.getByLabelText('Name');
    expect(name).toHaveFocus();
    expect(name).toHaveAccessibleDescription('Enter');
  });

  it('goes to the first usable option when the first error is on a group', async () => {
    render(<Example onSubmit={() => setErrors({ agree: 'Agree', pay: 'Choose' })} />);
    await save();
    expect(screen.getByRole('radio', { name: 'Per task' })).toHaveFocus();
  });

  it('goes to the first error the server returns', async () => {
    const work = deferred();
    render(
      <Example
        onSubmit={async () => {
          await work.promise;
          setErrors({ agree: 'Agree' });
        }}
      />,
    );
    await save();
    expect(screen.getByRole('button')).toHaveFocus();
    await act(async () => work.resolve());
    await waitFor(() => expect(screen.getByRole('checkbox')).toHaveFocus());
  });

  it('handles server errors that appear just after the promise settles', async () => {
    render(
      <Example
        onSubmit={async () => {
          setTimeout(() => act(() => setErrors({ name: 'Already used' })), 30);
        }}
      />,
    );
    await save();
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveFocus());
  });

  it('does not move focus if the person has moved to another field', async () => {
    const work = deferred();
    render(
      <Example
        onSubmit={async () => {
          await work.promise;
          setErrors({ name: 'Already used' });
        }}
      />,
    );
    await save();
    await userEvent.type(screen.getByLabelText('Notes'), 'Still typing');
    await act(async () => work.resolve());
    expect(screen.getByLabelText('Name')).toBeInvalid();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByLabelText('Notes')).toHaveFocus();
  });

  it('does not move focus if they keep typing in the field where they pressed Enter', async () => {
    const work = deferred();
    render(
      <Example
        onSubmit={async () => {
          await work.promise;
          setErrors({ name: 'Already used' });
        }}
      />,
    );
    await userEvent.type(screen.getByLabelText('Notes'), 'One{Enter} two');
    await act(async () => work.resolve());
    expect(screen.getByLabelText('Name')).toBeInvalid();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByLabelText('Notes')).toHaveFocus();
  });

  it('ignores errors that change without a submit, or long after one', async () => {
    render(<Example onSubmit={() => {}} />);
    screen.getByLabelText('Notes').focus();
    act(() => setErrors({ name: 'From a background check' }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByLabelText('Notes')).toHaveFocus();

    act(() => setErrors({}));
    await save();
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    act(() => setErrors({ name: 'From a background check' }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByRole('button')).toHaveFocus();
  });

  it('moves focus once per submit, then leaves it alone', async () => {
    render(<Example onSubmit={() => setErrors({ agree: 'Agree' })} />);
    await save();
    expect(screen.getByRole('checkbox')).toHaveFocus();
    act(() => setErrors({ agree: 'Agree', name: 'From a background check' }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByRole('checkbox')).toHaveFocus();
  });
});
