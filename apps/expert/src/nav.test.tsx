// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { checkNav } from '@aptura/ui';
import { createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { NAV, REDIRECTS } from './nav';
import { strandPages } from './pages';
import { App, createAppRouter } from './router';
import { HOME } from './site';
import { account, network } from './test/network';

function open(path: string) {
  network(() => ({ data: { user: account } }));
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />, { onCaughtError: () => undefined });
  return router;
}

const main = () => screen.getByRole('navigation', { name: 'Main' });
const findMain = () => screen.findByRole('navigation', { name: 'Main' });

async function axeViolations(target: Element) {
  // Axe is already pinned by the UI package. Resolve that install in this test only.
  const requireFromUi = createRequire(resolve('../../packages/ui/package.json'));
  const axe = requireFromUi('axe-core') as {
    run: (
      target: Element,
      options: { rules: Record<string, { enabled: boolean }> },
    ) => Promise<{ violations: { id: string }[] }>;
  };
  const results = await axe.run(target, { rules: { 'color-contrast': { enabled: false } } });
  return results.violations.map(({ id }) => id);
}

afterEach(() => window.localStorage.clear());

describe('the expert menu', () => {
  it('puts every route in exactly one menu group, so no page is orphaned', () => {
    expect(strandPages.length).toBeGreaterThan(15);
    expect(
      checkNav(
        NAV,
        strandPages.map(({ path }) => path),
      ),
    ).toEqual([]);
  });

  it('lands on Home, and keeps Opportunities under More', async () => {
    expect(HOME).toBe('/home');
    const router = open('/');
    await screen.findByRole('heading', { name: 'Home', level: 1 });
    expect(router.state.location.pathname).toBe('/home');
    expect(within(main()).getByRole('link', { name: 'Home' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    const more = within(main()).getByRole('button', { name: 'More' });
    fireEvent.click(more);
    expect(within(main()).getByRole('link', { name: 'Opportunities' })).toHaveAttribute(
      'href',
      '/opportunities',
    );
  });

  it.each(Object.entries(REDIRECTS))('sends the old link %s to %s', async (from, to) => {
    const router = open(from);
    await waitFor(() => expect(router.state.location.pathname).toBe(to));
    const tabs = await screen.findByRole('navigation', { name: 'Profile' });
    expect(within(tabs).getByRole('link', { current: 'page' })).toHaveAttribute('href', to);
  });

  it('shows the Profile tabs as links, with the current one marked', async () => {
    open('/profile/contact');
    const bar = await screen.findByRole('navigation', { name: 'Profile' });
    expect(
      within(bar)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/profile', '/profile/availability', '/profile/contact', '/profile/id-check']);
    expect(within(bar).getByRole('link', { name: 'Contact' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    // The sidebar still marks Profile as the place you are.
    expect(within(main()).getByRole('link', { name: 'Profile' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('opens More on an assessment page, works from the keyboard and passes axe', async () => {
    const user = userEvent.setup();
    open('/assessments/a1/result');
    const work = await within(await findMain()).findByRole('button', { name: 'More' });
    expect(work).toHaveAttribute('aria-expanded', 'true');
    const list = within(main()).getByRole('list', { name: 'More' });
    expect(work.getAttribute('aria-controls')).toBe(list.id);
    expect(within(list).getByRole('link', { name: 'Assessments' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    work.focus();
    await user.keyboard('{Enter}');
    expect(work).toHaveAttribute('aria-expanded', 'false');
    expect(list).not.toBeVisible();
    await user.keyboard(' ');
    expect(work).toHaveAttribute('aria-expanded', 'true');
    await user.tab();
    expect(within(list).getByRole('link', { name: 'Opportunities' })).toHaveFocus();
    document.documentElement.lang = 'en';
    expect(await axeViolations(main())).toEqual([]);
  });
});
