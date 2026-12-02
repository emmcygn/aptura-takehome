import type { ReactNode } from 'react';

/**
 * The menu as data. Each app writes one list of sections; the sidebar, the tab bars and the
 * "every route has a home" test all read it, so the three cannot drift apart.
 */

/** A sibling page shown in the tab bar. Its `href` must be one of its page's `routes`. */
export type NavTab = { label: string; href: `/${string}` };

export type NavPage = {
  label: string;
  /** Where the menu link goes. A query here must also match for the item to be current. */
  href: `/${string}`;
  /**
   * Every route this item owns, as written in the route files (`/jobs/$jobId`). Opening any of them
   * marks this item as current. A route belongs to exactly one item.
   */
  routes: readonly `/${string}`[];
  /** Sibling pages. Each one shows this tab bar at the top. */
  tabs?: readonly NavTab[];
};

/** A heading in the menu. A section with one page is shown as a plain link with that page's label. */
export type NavSection = { label: string; pages: readonly NavPage[] };

/** What the sidebar draws. */
export type NavItem = {
  label: string;
  href: string;
  /** The app decides this, because only its router knows which page is open. */
  active?: boolean;
  icon?: ReactNode;
  /** A number shown after the label, such as items waiting. */
  count?: number;
};

/** A heading that opens and closes a list of links. */
export type NavGroup = { label: string; items: readonly NavItem[] };

export type NavEntry = NavItem | NavGroup;

export const isNavGroup = (entry: NavEntry): entry is NavGroup => 'items' in entry;

function toRegExp(route: string) {
  const source = route
    .split('/')
    .map((part) => (part.startsWith('$') ? '[^/]+' : part.replace(/[.*+?^{}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${source}$`);
}

/** The route that best fits a pathname: a fixed part beats a `$param`, so `/a/held` beats `/a/$id`. */
export function matchRoute(routes: readonly string[], pathname: string): string | undefined {
  const params = (route: string) => route.split('/').filter((part) => part.startsWith('$')).length;
  return routes
    .filter((route) => toRegExp(route).test(pathname))
    .sort((a, b) => params(a) - params(b))[0];
}

function splitHref(href: string) {
  const url = new URL(href, 'http://nav.invalid');
  return { pathname: url.pathname, search: url.searchParams };
}

/** True if every query value the link sets is also in `search`. */
function queryMatches(href: string, pathname: string, search: string) {
  const link = splitHref(href);
  if (link.pathname !== pathname || [...link.search].length === 0) return false;
  const current = new URLSearchParams(search);
  return [...link.search].every(([key, value]) => current.get(key) === value);
}

/** The one menu item that is current, if any. A link with a matching query wins over a route. */
export function currentNavPage(
  sections: readonly NavSection[],
  pathname: string,
  search = '',
): NavPage | undefined {
  const pages = sections.flatMap((section) => section.pages);
  const byQuery = pages.find((page) => queryMatches(page.href, pathname, search));
  if (byQuery) return byQuery;
  const route = matchRoute(
    pages.flatMap((page) => page.routes),
    pathname,
  );
  return route === undefined
    ? undefined
    : pages.find((page) => (page.routes as readonly string[]).includes(route));
}

/** The sidebar entries for this location. `counts` is keyed by route. */
export function navEntries(
  sections: readonly NavSection[],
  location: { pathname: string; search?: string },
  counts: Readonly<Record<string, number | undefined>> = {},
): NavEntry[] {
  const current = currentNavPage(sections, location.pathname, location.search);
  const item = (page: NavPage): NavItem => {
    const found = page.routes.map((route) => counts[route]).filter((n) => n !== undefined);
    return {
      label: page.label,
      href: page.href,
      active: page === current,
      ...(found.length === 0 ? {} : { count: found.reduce((a, b) => a + b, 0) }),
    };
  };
  return sections.map((section) => {
    const [only] = section.pages;
    if (section.pages.length === 1 && only) return item(only);
    return { label: section.label, items: section.pages.map(item) };
  });
}

/** The tab bar for a route, if that route is one of a page's tabs. */
export function navTabs(
  sections: readonly NavSection[],
  route: string,
): { label: string; items: (NavTab & { active: boolean })[] } | undefined {
  for (const page of sections.flatMap((section) => section.pages)) {
    if (page.tabs?.some((tab) => tab.href === route)) {
      return {
        label: page.label,
        items: page.tabs.map((tab) => ({ ...tab, active: tab.href === route })),
      };
    }
  }
  return undefined;
}

/**
 * Checks the menu against the app's routes. Returns the problems, so a test can show them all:
 * a route with no item or more than one, an item route that does not exist, a tab outside its
 * page, or a link to nowhere.
 */
export function checkNav(sections: readonly NavSection[], routes: readonly string[]): string[] {
  const problems: string[] = [];
  const owners = new Map<string, string[]>();
  for (const section of sections) {
    for (const page of section.pages) {
      for (const route of page.routes) {
        owners.set(route, [...(owners.get(route) ?? []), `${section.label} > ${page.label}`]);
        if (!routes.includes(route))
          problems.push(`${page.label} owns ${route}, which is no route`);
      }
      const target = splitHref(page.href).pathname;
      if (matchRoute(routes, target) === undefined) {
        problems.push(`${page.label} links to ${page.href}, which is no route`);
      }
      for (const tab of page.tabs ?? []) {
        if (!page.routes.includes(tab.href)) {
          problems.push(`Tab ${tab.label} (${tab.href}) is not one of ${page.label}'s routes`);
        }
      }
    }
  }
  for (const route of routes) {
    const found = owners.get(route) ?? [];
    if (found.length === 0) problems.push(`${route} is in no menu group`);
    if (found.length > 1)
      problems.push(`${route} is in ${found.length} places: ${found.join(', ')}`);
  }
  return problems;
}
