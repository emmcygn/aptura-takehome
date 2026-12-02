import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FormEvent } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Button, ButtonLink, IconButton } from './button.js';
import { Form } from './form.js';
import { Input } from './input.js';
import { expectAccessible } from './test/axe.js';
import { deferred } from './test/deferred.js';
import { UiProvider } from './ui-provider.js';

describe('Button', () => {
  it('does not submit a form unless asked to', () => {
    render(<Button>Save</Button>);
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('type', 'button');
  });

  it.each([
    ['primary', 'text-on-fill'],
    ['secondary', 'text-ink'],
    ['ghost', 'text-ink'],
    ['danger', 'text-on-fill'],
  ] as const)('keeps the %s text colour next to the button text size', (variant, colour) => {
    render(<Button variant={variant}>Save</Button>);
    expect(screen.getByRole('button', { name: 'Save' })).toHaveClass(colour, 'text-button');
  });

  it('while loading, ignores clicks but keeps keyboard focus', async () => {
    const onClick = vi.fn();
    const { rerender } = render(<Button onClick={onClick}>Save</Button>);
    const button = screen.getByRole('button', { name: 'Save' });
    button.focus();

    rerender(
      <Button onClick={onClick} loading loadingLabel="Saving…">
        Save
      </Button>,
    );
    expect(button).toHaveFocus();
    expect(button).toHaveAccessibleName('Saving…');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAttribute('aria-busy', 'true');
    await userEvent.click(button);
    await userEvent.keyboard('{Enter}');
    expect(onClick).not.toHaveBeenCalled();
  });

  it('runs an async click once, even for two clicks before React re-renders', async () => {
    const { promise, resolve } = deferred();
    const onClick = vi.fn(() => promise);
    render(<Button onClick={onClick}>Send offer</Button>);
    const button = screen.getByRole('button', { name: 'Send offer' });

    act(() => {
      button.click();
      button.click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(button).toHaveAttribute('aria-busy', 'true');

    await act(async () => resolve());
    expect(button).not.toHaveAttribute('aria-busy');
    await userEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it('while loading, blocks submitting a plain form by click or by Enter in a field', async () => {
    const onSubmit = vi.fn((event: FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <input aria-label="Name" />
        <Button type="submit" loading>
          Save
        </Button>
      </form>,
    );
    await userEvent.click(screen.getByRole('button'));
    await userEvent.type(screen.getByLabelText('Name'), 'Ada{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('ButtonLink and IconButton', () => {
  it('renders the link component supplied by the app', () => {
    render(
      <UiProvider linkComponent={(props) => <a data-router-link {...props} />}>
        <ButtonLink href="/jobs">Browse opportunities</ButtonLink>
      </UiProvider>,
    );
    const link = screen.getByRole('link', { name: 'Browse opportunities' });
    expect(link).toHaveAttribute('href', '/jobs');
    expect(link).toHaveAttribute('data-router-link');
  });

  it('gives an icon-only button a name', async () => {
    render(
      <IconButton label="Close">
        <svg />
      </IconButton>,
    );
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    await expectAccessible();
  });
});

describe('Form', () => {
  it('submits once, and shows progress on its submit button until done', async () => {
    const { promise, resolve } = deferred();
    const onSubmit = vi.fn(() => promise);
    const { container } = render(
      <Form onSubmit={onSubmit}>
        <Input aria-label="Name" />
        <Button>Cancel</Button>
        <Button type="submit">Save</Button>
      </Form>,
    );
    const form = container.querySelector('form');
    if (!form) throw new Error('no form');

    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Cancel' })).not.toHaveAttribute('aria-busy');
    await userEvent.type(screen.getByLabelText('Name'), '{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await act(async () => resolve());
    await userEvent.type(screen.getByLabelText('Name'), '{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it('passes the form data, and leaves validation messages to the app', async () => {
    const onSubmit = vi.fn((data: FormData) => void data);
    const { container } = render(
      <Form onSubmit={onSubmit}>
        <Input aria-label="Name" name="name" />
        <Button type="submit">Save</Button>
      </Form>,
    );
    expect(container.querySelector('form')).toHaveAttribute('novalidate');
    await userEvent.type(screen.getByLabelText('Name'), 'Ada');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit.mock.calls[0]?.[0].get('name')).toBe('Ada');
  });
});
