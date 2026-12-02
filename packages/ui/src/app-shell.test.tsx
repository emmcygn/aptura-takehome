import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShell, type AppShellProps } from './app-shell.js';
import type { LinkProps } from './link.js';
import { expectAccessible } from './test/axe.js';
import { stubMatchMedia } from './test/match-media.js';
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

  it('gives a disabled link in the user menu nothing to open', async () => {
    renderShell({
      userMenu: { name: 'Ada', items: [{ label: 'Payments', href: '/pay', disabled: true }] },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Ada' }));
    const item = screen.getByRole('menuitem', { name: 'Payments' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item.closest('a')).toBeNull();
    expect(item).not.toHaveAttribute('href');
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

describe('AppShell grouped navigation', () => {
  const grouped = (active = '/jobs'): AppShellProps['navItems'] => [
    { label: 'Home', href: '/home', active: active === '/home' },
    {
      label: 'Sourcing',
      items: [
        { label: 'Sources', href: '/sources', active: active === '/sources', count: 2 },
        { label: 'Outreach', href: '/outreach', active: active === '/outreach', count: 3 },
      ],
    },
    {
      label: 'Pipeline',
      items: [{ label: 'Jobs', href: '/jobs', active: active === '/jobs' }],
    },
  ];

  afterEach(() => window.localStorage.clear());

  it('opens the group holding the current page and closes the rest, as disclosures', async () => {
    renderShell({ navItems: grouped('/jobs') });
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const pipeline = within(nav).getByRole('button', { name: 'Pipeline' });
    const sourcing = within(nav).getByRole('button', { name: /^Sourcing/ });
    expect(pipeline).toHaveAttribute('aria-expanded', 'true');
    expect(sourcing).toHaveAttribute('aria-expanded', 'false');
    // A closed group still says how many items wait inside it.
    expect(sourcing).toHaveTextContent('Sourcing 5');
    expect(document.getElementById(sourcing.getAttribute('aria-controls') ?? '')).not.toBeVisible();
    expect(within(nav).getByRole('list', { name: 'Pipeline' })).toBeVisible();
    expect(within(nav).getByRole('link', { name: 'Jobs' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).queryByRole('link', { name: /Sources/ })).toBeNull();
    document.title = 'Jobs';
    document.documentElement.lang = 'en-GB';
    await expectAccessible(document.documentElement, { fullPage: true });
  });

  it('opens and closes a group from the keyboard, and remembers it', async () => {
    const view = renderShell({ navItems: grouped('/jobs'), navStorageKey: 'test:nav' });
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const sourcing = within(nav).getByRole('button', { name: /^Sourcing/ });
    sourcing.focus();
    await userEvent.keyboard('{Enter}');
    expect(sourcing).toHaveAttribute('aria-expanded', 'true');
    await userEvent.tab();
    expect(within(nav).getByRole('link', { name: 'Sources 2' })).toHaveFocus();
    sourcing.focus();
    await userEvent.keyboard(' ');
    expect(sourcing).toHaveAttribute('aria-expanded', 'false');
    await userEvent.keyboard(' ');
    expect(JSON.parse(window.localStorage.getItem('test:nav') ?? '[]')).toEqual(
      expect.arrayContaining(['Pipeline', 'Sourcing']),
    );
    view.unmount();
    renderShell({ navItems: grouped('/home'), navStorageKey: 'test:nav' });
    expect(
      within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', {
        name: 'Sourcing',
      }),
    ).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens the new group when the current page moves into it', () => {
    const view = renderShell({ navItems: grouped('/home') });
    const nav = () => screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav()).getByRole('button', { name: /^Sourcing/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    view.rerender(
      <UiProvider linkComponent={TestLink}>
        <AppShell
          productName="Expert portal"
          homeHref="/"
          navItems={grouped('/outreach')}
          userMenu={{ name: 'Ada', items: [] }}
        >
          <h1>Outreach</h1>
        </AppShell>
      </UiProvider>,
    );
    expect(within(nav()).getByRole('button', { name: 'Sourcing' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(within(nav()).getByRole('link', { name: 'Outreach 3' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('shares open groups between the sidebar and the phone menu', async () => {
    renderShell({ navItems: grouped('/jobs') });
    await userEvent.click(screen.getByRole('button', { name: 'Open menu' }));
    const drawer = screen.getByRole('dialog', { name: 'Expert portal' });
    await userEvent.click(within(drawer).getByRole('button', { name: /^Sourcing/ }));
    await userEvent.click(within(drawer).getByRole('link', { name: 'Outreach 3' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(
      within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', {
        name: 'Sourcing',
      }),
    ).toHaveAttribute('aria-expanded', 'true');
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

  it('closes and focuses the content if the window becomes wide, and only then', async () => {
    const setWide = stubMatchMedia(false);
    renderShell();
    const opener = screen.getByRole('button', { name: 'Open menu' });
    // Widening while the menu is closed must not affect where focus goes later.
    act(() => setWide(true));
    act(() => setWide(false));
    await userEvent.click(opener);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(opener).toHaveFocus());

    await userEvent.click(opener);
    act(() => setWide(true));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());

    act(() => setWide(false));
    await userEvent.click(opener);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(opener).toHaveFocus());
  });
});
