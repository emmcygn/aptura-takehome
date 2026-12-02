// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { checkNav } from '@aptura/ui';
import { createMemoryHistory } from '@tanstack/react-router';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { NAV } from './nav';
import { strandPages } from './pages';
import { App, createAppRouter } from './router';
import { account, network } from './test/network';

function open(path: string) {
  network(() => ({ data: { user: account } }));
  render(<App router={createAppRouter(createMemoryHistory({ initialEntries: [path] }))} />);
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

describe('the ops menu', () => {
  it('puts every route in exactly one menu group, so no page is orphaned', () => {
    expect(strandPages.length).toBeGreaterThan(20);
    expect(
      checkNav(
        NAV,
        strandPages.map(({ path }) => path),
      ),
    ).toEqual([]);
  });

  it('marks a detail page under its list, with the group open', async () => {
    open('/projects/p1/staffing');
    const link = await within(await findMain()).findByRole('link', { name: 'Projects' });
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(within(main()).getByRole('button', { name: 'Projects' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(within(main()).getByRole('button', { name: 'Pipeline' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('marks Duplicates, not Overview, on the duplicates tab of /sourcing', async () => {
    open('/sourcing?tab=duplicates');
    const link = await within(await findMain()).findByRole('link', { name: 'Duplicates' });
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(within(main()).getByRole('link', { name: 'Overview' })).not.toHaveAttribute(
      'aria-current',
    );
  });

  it.each([
    ['/outreach/sequences', 'Outreach', ['Campaigns', 'Sequences', 'Templates'], 'Sequences'],
    ['/assessments/held', 'Assessments', ['Library', 'Held results'], 'Held results'],
  ])('shows sibling tabs as links on %s', async (path, label, tabs, current) => {
    open(path);
    const bar = await screen.findByRole('navigation', { name: label });
    expect(
      within(bar)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(tabs);
    expect(within(bar).getByRole('link', { name: current })).toHaveAttribute(
      'aria-current',
      'page',
    );
    // Exactly one tab is current, even where one tab's path starts another's.
    expect(within(bar).getAllByRole('link', { current: 'page' })).toHaveLength(1);
    expect(within(main()).getAllByRole('link', { current: 'page' })).toHaveLength(1);
    // The tab bar sits right under the page heading.
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.nextElementSibling).toBe(bar);
  });

  it('has no tab bar on a page without siblings', async () => {
    open('/jobs');
    await screen.findByRole('heading', { name: 'Jobs', level: 1 });
    expect(screen.getAllByRole('navigation')).toEqual([main()]);
  });

  it('opens and closes groups with the keyboard, remembers them, and passes axe', async () => {
    const user = userEvent.setup();
    open('/jobs');
    await screen.findByRole('heading', { name: 'Jobs', level: 1 });
    const quality = within(main()).getByRole('button', { name: 'Quality' });
    expect(quality).toHaveAttribute('aria-controls');
    quality.focus();
    await user.keyboard('{Enter}');
    expect(quality).toHaveAttribute('aria-expanded', 'true');
    const list = within(main()).getByRole('list', { name: 'Quality' });
    expect(quality.getAttribute('aria-controls')).toBe(list.id);
    await user.tab();
    expect(within(list).getByRole('link', { name: 'Reviews' })).toHaveFocus();
    expect(JSON.parse(window.localStorage.getItem('aptura:ops:nav-open') ?? '[]')).toContain(
      'Quality',
    );
    quality.focus();
    await user.keyboard(' ');
    expect(quality).toHaveAttribute('aria-expanded', 'false');
    expect(list).not.toBeVisible();
    document.documentElement.lang = 'en';
    expect(await axeViolations(main())).toEqual([]);
  });
});
