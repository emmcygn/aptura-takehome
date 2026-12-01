import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button } from './button.js';
import { ConfirmDialog, type ConfirmDialogProps } from './confirm-dialog.js';
import { Dialog } from './dialog.js';
import { DropdownMenu } from './dropdown-menu.js';
import { Tabs } from './tabs.js';
import { expectAccessible } from './test/axe.js';
import { deferred, type Deferred } from './test/deferred.js';
import { useToast } from './toast.js';
import { Tooltip } from './tooltip.js';
import { UiProvider } from './ui-provider.js';

describe('Dialog', () => {
  function Example() {
    const [open, setOpen] = useState(false);
    return (
      <UiProvider density="compact">
        <Button onClick={() => setOpen(true)}>Edit role</Button>
        <Dialog
          open={open}
          onOpenChange={setOpen}
          title="Edit role"
          description="Changes are visible to experts."
          footer={<Button>Save</Button>}
        >
          <input aria-label="Title" />
        </Dialog>
      </UiProvider>
    );
  }

  it('moves focus in, keeps it inside, and returns it on Escape', async () => {
    render(<Example />);
    const opener = screen.getByRole('button', { name: 'Edit role' });
    await userEvent.click(opener);

    const dialog = screen.getByRole('dialog', { name: 'Edit role' });
    expect(dialog).toHaveAccessibleDescription('Changes are visible to experts.');
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveFocus();
    for (let i = 0; i < 6; i += 1) {
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
      await userEvent.tab();
    }
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('keeps the app density, even though it renders outside the app element', async () => {
    render(<Example />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit role' }));
    expect(screen.getByRole('dialog')).toHaveAttribute('data-density', 'compact');
    await expectAccessible(screen.getByRole('dialog'));
  });

  it('closes with the close button', async () => {
    render(<Example />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit role' }));
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('ConfirmDialog', () => {
  function Example(props: Partial<ConfirmDialogProps>) {
    const [open, setOpen] = useState(false);
    return (
      <UiProvider>
        <Button onClick={() => setOpen(true)}>Open</Button>
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title="Decline this applicant?"
          description="They will be told by email."
          confirmLabel="Decline"
          tone="danger"
          onConfirm={() => {}}
          {...props}
        />
      </UiProvider>
    );
  }
  const reason = { label: 'Reason', hint: 'Only ops can see this', required: true };

  it('starts on Cancel, so a stray Enter does nothing risky', async () => {
    const onConfirm = vi.fn();
    render(<Example onConfirm={onConfirm} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Decline this applicant?' });
    expect(dialog).toHaveAccessibleDescription('They will be told by email.');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onConfirm).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus());
  });

  it('asks for a required reason, and will not continue with only spaces', async () => {
    const onConfirm = vi.fn();
    render(<Example reason={reason} onConfirm={onConfirm} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const box = screen.getByRole('textbox', { name: 'Reason' });
    expect(box).toHaveFocus();
    expect(box).toBeRequired();
    await expectAccessible(screen.getByRole('alertdialog'));

    await userEvent.type(box, '   ');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(box).toHaveFocus();
    expect(box).toHaveAccessibleDescription('Only ops can see this Enter a reason to continue.');

    await userEvent.type(box, 'No GMC licence ');
    expect(box).not.toHaveAttribute('aria-invalid');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('No GMC licence');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('while working, runs once and cannot be closed, then closes when done', async () => {
    const work = deferred();
    const onConfirm = vi.fn(() => work.promise);
    render(<Example onConfirm={onConfirm} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const confirm = screen.getByRole('button', { name: 'Decline' });
    act(() => {
      confirm.click();
      confirm.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveAttribute('aria-busy', 'true');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();

    await act(async () => work.resolve());
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('stays open with the reason and an error when the action fails', async () => {
    const onConfirm = vi.fn(() => Promise.reject(new Error('boom: internal detail')));
    render(<Example reason={reason} onConfirm={onConfirm} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    await userEvent.type(screen.getByRole('textbox'), 'Duplicate');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Something went wrong. Please try again.');
    expect(alert).not.toHaveTextContent('boom');
    expect(screen.getByRole('textbox')).toHaveValue('Duplicate');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('lets the app choose the error text', async () => {
    render(
      <Example
        onConfirm={() => Promise.reject(new Error('Already declined'))}
        getErrorMessage={(error) => (error instanceof Error ? error.message : 'Failed')}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Already declined');
  });

  it('starts with an empty reason each time it opens', async () => {
    render(<Example reason={reason} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    await userEvent.type(screen.getByRole('textbox'), 'Half-typed');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('links the missing-reason error before moving focus to the box', async () => {
    render(<Example reason={reason} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const box = screen.getByRole('textbox');
    const heard: string[] = [];
    box.addEventListener('focus', () => {
      const ids = box.getAttribute('aria-describedby')?.split(' ') ?? [];
      heard.push(ids.map((id) => document.getElementById(id)?.textContent).join(' '));
    });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
      expect(box).toHaveFocus();
      expect(heard).toHaveLength(attempt);
      expect(heard.at(-1)).toContain('Enter a reason to continue.');
    }
  });
});

function animateConfirmationExit() {
  const getComputedStyle = window.getComputedStyle.bind(window);
  return vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const style = getComputedStyle(element, pseudo);
    if (element.getAttribute('role') === 'alertdialog') {
      Object.defineProperty(style, 'animationName', {
        get: () => (element.getAttribute('data-state') === 'closed' ? 'fade-out' : 'none'),
      });
    }
    return style;
  });
}

function finishExit(shell: HTMLElement): void {
  const event = new Event('animationend', { bubbles: true });
  Object.defineProperty(event, 'animationName', { value: 'fade-out' });
  fireEvent(shell, event);
}

describe('ConfirmDialog exit focus', () => {
  function view(open: boolean, onOpenChange: (next: boolean) => void, withReason: boolean) {
    return (
      <StrictMode>
        <UiProvider>
          <button type="button">Open confirmation</button>
          <ConfirmDialog
            open={open}
            onOpenChange={onOpenChange}
            title="Remove applicant?"
            description="Their history will stay."
            confirmLabel="Remove"
            reason={withReason ? { label: 'Reason' } : undefined}
            onConfirm={() => {}}
          />
        </UiProvider>
      </StrictMode>
    );
  }

  it.each([false, true])(
    'moves focus into every rapid reopening and restores it after Escape (reason: %s)',
    async (withReason) => {
      const styles = animateConfirmationExit();
      const onOpenChange = vi.fn();
      try {
        const { rerender } = render(view(false, onOpenChange, withReason));
        const opener = screen.getByRole('button', { name: 'Open confirmation' });
        opener.focus();
        const returned = vi.fn();
        opener.addEventListener('focus', returned);
        rerender(view(true, onOpenChange, withReason));
        const initialFocus = () =>
          withReason ? screen.getByRole('textbox') : screen.getByRole('button', { name: 'Cancel' });
        expect(initialFocus()).toHaveFocus();

        for (let count = 1; count <= 3; count++) {
          const old = screen.getByRole('alertdialog');
          await userEvent.keyboard('{Escape}');
          expect(onOpenChange).toHaveBeenCalledTimes(count);
          expect(onOpenChange).toHaveBeenLastCalledWith(false);
          rerender(view(false, onOpenChange, withReason));
          expect(old).toBeInTheDocument();
          rerender(view(true, onOpenChange, withReason));
          expect(initialFocus()).toHaveFocus();
          expect(screen.getByRole('alertdialog')).not.toBe(old);
          await userEvent.tab({ shift: true });
          expect(screen.getByRole('button', { name: 'Remove' })).toHaveFocus();
          await userEvent.tab();
          expect(initialFocus()).toHaveFocus();
          expect(returned).not.toHaveBeenCalled();
        }

        const last = screen.getByRole('alertdialog');
        await userEvent.keyboard('{Escape}');
        expect(onOpenChange).toHaveBeenCalledTimes(4);
        rerender(view(false, onOpenChange, withReason));
        finishExit(last);
        await waitFor(() => expect(opener).toHaveFocus());
        expect(returned).toHaveBeenCalledTimes(1);
      } finally {
        styles.mockRestore();
      }
    },
  );

  it('hides the retained shell, makes it inert and ignores Escape while closing', async () => {
    const styles = animateConfirmationExit();
    const onOpenChange = vi.fn();
    try {
      const { rerender } = render(view(true, onOpenChange, false));
      const shell = screen.getByRole('alertdialog');
      rerender(view(false, onOpenChange, false));
      expect(shell).toBeInTheDocument();
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(shell).toHaveAttribute('inert');
      await userEvent.keyboard('{Escape}');
      expect(onOpenChange).not.toHaveBeenCalled();
      finishExit(shell);
    } finally {
      styles.mockRestore();
    }
  });
});

describe('ConfirmDialog when an old request finishes late', () => {
  const onOpenChange = vi.fn();
  afterEach(() => onOpenChange.mockReset());

  const formatOldError = vi.fn(() => 'An old request failed');
  afterEach(() => formatOldError.mockClear());

  function dialog(record: string, open: boolean, onConfirm: () => unknown) {
    return (
      <UiProvider>
        <ConfirmDialog
          open={open}
          onOpenChange={onOpenChange}
          title={`Decline ${record}?`}
          description="They will be told by email."
          confirmLabel="Decline"
          reason={{ label: 'Reason' }}
          onConfirm={onConfirm}
          getErrorMessage={record === 'Ada' ? formatOldError : undefined}
        />
      </UiProvider>
    );
  }
  const confirmButton = () => screen.getByRole('button', { name: 'Decline' });

  /** Starts a request for Ada, then the app closes that dialog and opens one for Grace. */
  async function startAdaThenOpenGrace(onConfirmGrace: () => unknown = () => {}, animate = false) {
    const ada = deferred();
    const { rerender } = render(dialog('Ada', true, () => ada.promise));
    await userEvent.type(screen.getByRole('textbox'), 'For Ada');
    await userEvent.click(confirmButton());
    const shell = screen.getByRole('alertdialog');
    rerender(dialog('Ada', false, () => {}));
    if (animate) {
      expect(shell).toBeInTheDocument();
      expect(shell).toHaveAttribute('data-state', 'closed');
    }
    rerender(dialog('Grace', true, onConfirmGrace));
    const nextShell = screen.getByRole('alertdialog', { name: 'Decline Grace?' });
    expect(nextShell).toBeInTheDocument();
    if (animate) expect(nextShell).not.toBe(shell);
    return ada;
  }
  const finishers: [string, (work: Deferred) => void][] = [
    ['succeeds', (work) => work.resolve()],
    ['fails', (work) => work.reject(new Error('old'))],
  ];

  it.each(finishers)('leaves the new dialog alone when the old one %s', async (_name, finish) => {
    const ada = await startAdaThenOpenGrace();
    expect(confirmButton()).not.toHaveAttribute('aria-busy');
    expect(screen.getByRole('textbox')).toHaveValue('');
    await userEvent.type(screen.getByRole('textbox'), 'For Grace');

    await act(async () => finish(ada));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(formatOldError).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('For Grace');

    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('can close the new dialog while the old request is still running', async () => {
    await startAdaThenOpenGrace();
    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(finishers)('keeps the new dialog busy when the old one %s', async (_name, finish) => {
    const grace = deferred();
    const ada = await startAdaThenOpenGrace(() => grace.promise);
    await userEvent.click(confirmButton());
    await act(async () => finish(ada));
    expect(confirmButton()).toHaveAttribute('aria-busy', 'true');
    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(formatOldError).not.toHaveBeenCalled();

    await act(async () => grace.resolve());
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(finishers)('does nothing after unmounting when the request %s', async (_name, finish) => {
    const ada = deferred();
    const { unmount } = render(dialog('Ada', true, () => ada.promise));
    await userEvent.click(confirmButton());
    unmount();
    await act(async () => finish(ada));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(formatOldError).not.toHaveBeenCalled();
  });

  it.each(finishers)(
    'isolates a new request when the old one %s during the exit animation',
    async (_name, finish) => {
      const styles = animateConfirmationExit();
      try {
        const grace = deferred();
        const confirmGrace = vi.fn(() => grace.promise);
        const ada = await startAdaThenOpenGrace(confirmGrace, true);
        const reason = screen.getByRole('textbox');
        expect(reason).toHaveValue('');
        await userEvent.type(reason, 'For Grace');
        await userEvent.click(confirmButton());
        expect(confirmGrace).toHaveBeenCalledExactlyOnceWith('For Grace');

        await act(async () => finish(ada));
        expect(onOpenChange).not.toHaveBeenCalled();
        expect(formatOldError).not.toHaveBeenCalled();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(reason).toHaveValue('For Grace');
        expect(confirmButton()).toHaveAttribute('aria-busy', 'true');
        await userEvent.keyboard('{Escape}');
        expect(onOpenChange).not.toHaveBeenCalled();

        await act(async () => grace.resolve());
        expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
      } finally {
        styles.mockRestore();
      }
    },
  );
});

describe('DropdownMenu', () => {
  it('gives a disabled link nothing to open, and skips it with the keyboard', async () => {
    render(
      <UiProvider>
        <DropdownMenu
          trigger={<Button>Actions</Button>}
          items={[
            { label: 'Contract', href: '#contract', disabled: true },
            { label: 'Review', href: '#review' },
          ]}
        />
      </UiProvider>,
    );
    const url = window.location.href;
    screen.getByRole('button', { name: 'Actions' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: 'Review' })).toHaveFocus();

    const item = screen.getByRole('menuitem', { name: 'Contract' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item.closest('a')).toBeNull();
    fireEvent.click(item);
    fireEvent.click(item, { metaKey: true });
    fireEvent.keyDown(item, { key: 'Enter' });
    expect(window.location.href).toBe(url);
  });

  it('does not hide the rest of the page, which can still hold focus, while open', async () => {
    render(
      <UiProvider>
        <main>
          <DropdownMenu
            trigger={<Button>Actions</Button>}
            items={[{ label: 'Edit', onSelect: () => {} }]}
          />
          <Button>Other</Button>
        </main>
      </UiProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
    // Inside the landmark, so people moving between landmarks can still find the menu.
    expect(screen.getByRole('main')).toContainElement(screen.getByRole('menu'));
    expect(screen.getByRole('button', { name: 'Other' })).toBeInTheDocument();
    await expectAccessible(document.body, { fullPage: true });

    await userEvent.click(screen.getByRole('button', { name: 'Other' }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Other' })).toHaveFocus();
  });

  it('works with the keyboard inside a dialog, and Escape closes only the menu', async () => {
    const onEdit = vi.fn();
    const onOpenChange = vi.fn();
    function Example() {
      const [open, setOpen] = useState(true);
      return (
        <UiProvider>
          <Dialog
            open={open}
            onOpenChange={(next) => {
              onOpenChange(next);
              setOpen(next);
            }}
            title="Role"
          >
            <DropdownMenu
              trigger={<Button>Actions</Button>}
              items={[
                { label: 'Copy', onSelect: () => {} },
                { label: 'Edit', onSelect: onEdit },
              ]}
            />
          </Dialog>
        </UiProvider>
      );
    }
    render(<Example />);
    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();
    await userEvent.keyboard('{Enter}{ArrowDown}{Enter}');
    await waitFor(() => expect(onEdit).toHaveBeenCalledTimes(1));
    expect(trigger).toHaveFocus();

    await userEvent.keyboard('{Enter}{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());

    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens, moves and selects with the keyboard, then returns focus', async () => {
    const onEdit = vi.fn();
    const onArchive = vi.fn();
    render(
      <UiProvider density="compact">
        <DropdownMenu
          trigger={<Button>Actions</Button>}
          items={[
            { label: 'Edit', onSelect: onEdit },
            { label: 'View applicants', href: '/applicants' },
            { label: 'Archive', onSelect: onArchive, tone: 'danger' },
          ]}
        />
      </UiProvider>,
    );
    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
    expect(screen.getByRole('menu')).toHaveAttribute('data-density', 'compact');
    expect(screen.getByRole('menuitem', { name: 'View applicants' })).toHaveAttribute(
      'href',
      '/applicants',
    );
    await expectAccessible(screen.getByRole('menu'));

    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    await waitFor(() => expect(onArchive).toHaveBeenCalledTimes(1));
    expect(onEdit).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
  });

  it('runs nothing when closed with Escape, even after an earlier choice', async () => {
    const onEdit = vi.fn();
    render(
      <UiProvider>
        <DropdownMenu
          trigger={<Button>Actions</Button>}
          items={[{ label: 'Edit', onSelect: onEdit }]}
        />
      </UiProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    await waitFor(() => expect(onEdit).toHaveBeenCalledTimes(1));

    await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Actions' })).toHaveFocus());
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it('returns focus to the menu button after a dialog opened from the menu closes', async () => {
    function Example() {
      const [open, setOpen] = useState(false);
      return (
        <UiProvider>
          <DropdownMenu
            trigger={<Button>Actions</Button>}
            items={[{ label: 'Decline', onSelect: () => setOpen(true) }]}
          />
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="Decline?"
            description="They will be told by email."
            confirmLabel="Decline"
            onConfirm={() => {}}
          />
        </UiProvider>
      );
    }
    render(<Example />);
    await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Decline' }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Actions' })).toHaveFocus());
  });
});

describe('focus after a dialog closes', () => {
  it('goes to the main content when the button that opened it has gone', async () => {
    function Example() {
      const [deleted, setDeleted] = useState(false);
      const [open, setOpen] = useState(false);
      return (
        <UiProvider>
          <main tabIndex={-1}>
            {!deleted && <Button onClick={() => setOpen(true)}>Delete row</Button>}
          </main>
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="Delete?"
            description="The row will be gone."
            confirmLabel="Delete"
            onConfirm={() => setDeleted(true)}
          />
        </UiProvider>
      );
    }
    render(<Example />);
    await userEvent.click(screen.getByRole('button', { name: 'Delete row' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });
});

describe('Tabs', () => {
  it('switches with the arrow keys and labels each panel', async () => {
    render(
      <Tabs
        label="Applicant"
        items={[
          { value: 'profile', label: 'Profile', content: 'Profile content' },
          { value: 'history', label: 'History', count: 3, content: 'History content' },
        ]}
      />,
    );
    expect(screen.getByRole('tablist', { name: 'Applicant' })).toBeInTheDocument();
    expect(screen.getByRole('tabpanel', { name: 'Profile' })).toHaveTextContent('Profile content');
    await userEvent.click(screen.getByRole('tab', { name: 'Profile' }));
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'History 3' })).toHaveFocus();
    expect(screen.getByRole('tabpanel')).toHaveTextContent('History content');
    await expectAccessible();
  });
});

describe('Tooltip', () => {
  it('shows on keyboard focus, describes its button, and hides on Escape', async () => {
    render(
      <UiProvider>
        <Tooltip content="Counts only finished projects">
          <Button>Projects</Button>
        </Tooltip>
      </UiProvider>,
    );
    await userEvent.tab();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Counts only finished projects');
    expect(screen.getByRole('button')).toHaveAccessibleDescription('Counts only finished projects');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
});

describe('Toast', () => {
  function Example() {
    const toast = useToast();
    return (
      <>
        <Button onClick={() => toast({ title: 'Saved', description: 'Role updated' })}>Save</Button>
        <Button onClick={() => toast({ title: 'Not saved', tone: 'danger' })}>Fail</Button>
      </>
    );
  }

  it('shows messages, keeps several at once, and dismisses one at a time', async () => {
    render(
      <UiProvider density="compact">
        <Example />
      </UiProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(screen.getByRole('button', { name: 'Fail' }));

    const list = screen.getByRole('region', { name: /Messages/ });
    expect(within(list).getByText('Role updated')).toBeVisible();
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    for (const item of items) expect(item).toHaveAttribute('data-density', 'compact');
    await expectAccessible();

    await userEvent.click(within(list).getAllByRole('button', { name: 'Dismiss' })[0]!);
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1));
  });

  it('explains what is wrong when there is no UiProvider', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<Example />)).toThrow('useToast must be used inside UiProvider');
    quiet.mockRestore();
  });
});

it('constrains the user menu to the available width and wraps long text', async () => {
  render(
    <DropdownMenu
      trigger={<Button>Account</Button>}
      heading={'a'.repeat(64) + '@example.test'}
      items={[{ label: 'a'.repeat(200), onSelect() {} }]}
    />,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Account' }));
  expect(screen.getByRole('menu')).toHaveClass(
    'max-w-(--radix-dropdown-menu-content-available-width)',
    'wrap-anywhere',
  );
});
