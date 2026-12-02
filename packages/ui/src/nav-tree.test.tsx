import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  checkNav,
  currentNavPage,
  matchRoute,
  navEntries,
  navTabs,
  type NavSection,
} from './nav-tree.js';
import { TabNav } from './tab-nav.js';
import { expectAccessible } from './test/axe.js';

const sections: NavSection[] = [
  {
    label: 'Home',
    pages: [{ label: 'Who is stuck', href: '/onboarding', routes: ['/onboarding'] }],
  },
  {
    label: 'Sourcing',
    pages: [
      { label: 'Overview', href: '/sourcing', routes: ['/sourcing'] },
      { label: 'Duplicates', href: '/sourcing?tab=duplicates', routes: [] },
      {
        label: 'Outreach',
        href: '/outreach',
        routes: ['/outreach', '/outreach/sequences', '/outreach/sequences/$sequenceId'],
        tabs: [
          { label: 'Campaigns', href: '/outreach' },
          { label: 'Sequences', href: '/outreach/sequences' },
        ],
      },
    ],
  },
];
const routes = [
  '/onboarding',
  '/sourcing',
  '/outreach',
  '/outreach/sequences',
  '/outreach/sequences/$sequenceId',
];

describe('matchRoute', () => {
  it('prefers fixed parts over params, and never matches a longer path', () => {
    expect(matchRoute(['/a/$id', '/a/held'], '/a/held')).toBe('/a/held');
    expect(matchRoute(['/a/$id', '/a/held'], '/a/7')).toBe('/a/$id');
    expect(matchRoute(['/a/$id'], '/a/7/more')).toBeUndefined();
  });
});

describe('navEntries', () => {
  it('shows a one-page section as a link and marks exactly one item current', () => {
    const entries = navEntries(sections, { pathname: '/outreach/sequences/s1' });
    expect(entries[0]).toEqual({ label: 'Who is stuck', href: '/onboarding', active: false });
    expect(entries[1]).toMatchObject({
      label: 'Sourcing',
      items: [{ active: false }, { active: false }, { label: 'Outreach', active: true }],
    });
  });

  it('lets a link with a query win over the route it shares', () => {
    expect(currentNavPage(sections, '/sourcing', '?tab=duplicates')?.label).toBe('Duplicates');
    expect(currentNavPage(sections, '/sourcing', '')?.label).toBe('Overview');
  });

  it('adds up counts across every route an item owns', () => {
    const [, sourcing] = navEntries(
      sections,
      { pathname: '/onboarding' },
      { '/outreach': 2, '/outreach/sequences': 1 },
    );
    expect(sourcing).toMatchObject({ items: [{}, {}, { count: 3 }] });
  });
});

describe('navTabs', () => {
  it('gives a tab page its siblings, and gives a detail page none', () => {
    expect(navTabs(sections, '/outreach/sequences')).toEqual({
      label: 'Outreach',
      items: [
        { label: 'Campaigns', href: '/outreach', active: false },
        { label: 'Sequences', href: '/outreach/sequences', active: true },
      ],
    });
    expect(navTabs(sections, '/outreach/sequences/$sequenceId')).toBeUndefined();
  });
});

describe('checkNav', () => {
  it('passes a menu where every route has one home', () => {
    expect(checkNav(sections, routes)).toEqual([]);
  });

  it('names orphans, doubles, dead routes, stray tabs and dead links', () => {
    const broken: NavSection[] = [
      {
        label: 'A',
        pages: [
          {
            label: 'One',
            href: '/gone',
            routes: ['/x', '/ghost'],
            tabs: [{ label: 'Stray', href: '/y' }],
          },
          { label: 'Two', href: '/x', routes: ['/x'] },
        ],
      },
    ];
    expect(checkNav(broken, ['/x', '/y', '/orphan'])).toEqual([
      'One owns /ghost, which is no route',
      'One links to /gone, which is no route',
      "Tab Stray (/y) is not one of One's routes",
      '/x is in 2 places: A > One, A > Two',
      '/y is in no menu group',
      '/orphan is in no menu group',
    ]);
  });
});

describe('TabNav', () => {
  it('is a labelled nav of links with the current one marked', async () => {
    const tabs = navTabs(sections, '/outreach');
    if (!tabs) throw new Error('expected tabs');
    render(
      <main>
        <h1>Outreach</h1>
        <TabNav label={tabs.label} items={tabs.items} />
      </main>,
    );
    const nav = screen.getByRole('navigation', { name: 'Outreach' });
    expect(within(nav).getByRole('link', { name: 'Campaigns' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(nav).getByRole('link', { name: 'Sequences' })).toHaveAttribute(
      'href',
      '/outreach/sequences',
    );
    await expectAccessible(nav);
  });
});
