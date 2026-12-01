import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShell, type AppShellProps } from './app-shell.js';
import type { LinkProps } from './link.js';
import { expectAccessible } from './test/axe.js';
import { UiProvider } from './ui-provider.js';

function TestLink({ onClick, ...props }: LinkProps) {
  return (
    <a
      data-router-link
      {...props}
      onClick={(event) => {
        event.preventDefault(); // jsdom cannot navigate
        onClick?.(event);
      }}
    />
  );
}

const onSignOut = vi.fn();

function renderShell(props: Partial<AppShellProps> = {}) {
  return render(
    <UiProvider linkComponent={TestLink}>
      <AppShell
        productName="Expert portal"
        homeHref="/"
        navItems={[
          { label: 'Jobs', href: '/jobs', active: true },
          { label: 'My applications', href: '/applications', count: 2 },
        ]}
        userMenu={{
          name: 'Ada Lovelace',
          detail: 'ada@example.com',
          items: [
            { label: 'Profile', href: '/profile' },
            { label: 'Sign out', onSelect: onSignOut },
          ],
        }}
        notifications={<button type="button">Notifications</button>}
        {...props}
      >
        <h1>Jobs</h1>
      </AppShell>
    </UiProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  onSignOut.mockReset();
});

describe('AppShell', () => {
  it('shows navigation through the app link component and marks the current page', async () => {
    renderShell();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const current = within(nav).getByRole('link', { name: 'Jobs' });
    expect(current).toHaveAttribute('aria-current', 'page');
    expect(current).toHaveAttribute('data-router-link');
    expect(within(nav).getByRole('link', { name: 'My applications 2' })).not.toHaveAttribute(
      'aria-current',
    );
    // Each app's index.html sets these two.
    document.title = 'Jobs';
    document.documentElement.lang = 'en-GB';
    await expectAccessible(document.documentElement, { fullPage: true });
  });

  it('puts the skip link first; it focuses the content and leaves the URL alone', async () => {
    renderShell();
    const url = window.location.href;
    await userEvent.tab();
    expect(screen.getByRole('link', { name: 'Skip to main content' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('main')).toHaveFocus();
    expect(window.location.href).toBe(url);
  });

  it('renders the notifications slot once, so its state and requests are not doubled', () => {
    renderShell();
    expect(screen.getAllByRole('button', { name: 'Notifications' })).toHaveLength(1);
  });

  it('opens the user menu with the keyboard and runs its actions', async () => {
    renderShell();
    const trigger = screen.getByRole('button', { name: /Ada Lovelace/ });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: 'Profile' })).toHaveAttribute('href', '/profile');
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(onSignOut).toHaveBeenCalledTimes(1));
  });
});

describe('AppShell mobile navigation', () => {
  it('opens as a dialog, keeps focus inside, and returns focus on Escape', async () => {
    renderShell();
    const opener = screen.getByRole('button', { name: 'Open menu' });
    await userEvent.click(opener);
    const drawer = screen.getByRole('dialog', { name: 'Expert portal' });
    for (let i = 0; i < 5; i += 1) {
      expect(drawer).toContainElement(document.activeElement as HTMLElement);
      await userEvent.tab();
    }
    await expectAccessible(drawer);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('closes when a link is chosen, and moves focus to the new page', async () => {
    renderShell();
    await userEvent.click(screen.getByRole('button', { name: 'Open menu' }));
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('link', { name: /My applications/ }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });

  it('closes if the window becomes wide, so it cannot trap focus out of sight', async () => {
    let onChange: (event: { matches: boolean }) => void = () => {};
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: (_type: string, listener: typeof onChange) => {
        onChange = listener;
      },
      removeEventListener: () => {},
    }));
    renderShell();
    await userEvent.click(screen.getByRole('button', { name: 'Open menu' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    onChange({ matches: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});
