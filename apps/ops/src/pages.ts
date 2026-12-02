import type { ComponentType } from 'react';

export type PageProps = { params: Readonly<Record<string, string | undefined>> };
export type BadgeProps = { report: (count: number | undefined) => void };
type PageModule = {
  default: ComponentType<PageProps>;
};
type LoadPage = () => Promise<PageModule>;
type Definition = {
  path: `/${string}`;
  title: string;
  navOrder?: number;
  /** Puts the menu item under a heading. Routes don't change. */
  navGroup?: NavGroup;
  /** A shorter menu label than the page title, when the group heading already says it. */
  navLabel?: string;
};

/** Menu groups, in the order they appear after the ungrouped items. */
export const NAV_GROUPS = ['Sourcing', 'Internal tools'] as const;
export type NavGroup = (typeof NAV_GROUPS)[number];

type LoadBadge = () => Promise<{ default: ComponentType<BadgeProps> }>;

export type Page = Definition & { load: LoadPage; loadBadge?: LoadBadge };

export function definePage(definition: Definition): Definition {
  return definition;
}

export function collectPages(
  definitions: Record<string, Definition>,
  components: Record<string, LoadPage>,
  badges: Record<string, LoadBadge> = {},
): Page[] {
  for (const component of Object.keys(components)) {
    const definition = component.replace(/\.page\.tsx$/, '.route.ts');
    if (!Object.hasOwn(definitions, definition)) {
      throw new Error(`Missing route definition ${definition} for ${component}`);
    }
  }
  const seen = new Map<string, string>();
  return Object.entries(definitions).map(([file, definition]) => {
    const { path } = definition;
    if (
      !/^\/(?:[a-z0-9_-]+|\$[a-z][\w]*)(?:\/(?:[a-z0-9_-]+|\$[a-z][\w]*))*$/.test(path) ||
      /^\/(?:api|sign-in|sign-up|fake)(?:\/|$)/.test(path)
    ) {
      throw new Error(`Invalid or reserved page path "${path}" in ${file}`);
    }
    const shape = path.replace(/\$[a-z][\w]*/g, '$');
    const original = seen.get(shape);
    if (original) throw new Error(`Duplicate page path "${path}" in ${original} and ${file}`);
    seen.set(shape, file);
    const component = file.replace(/\.route\.ts$/, '.page.tsx');
    const load = components[component];
    if (!load) throw new Error(`Missing page file ${component} for ${file}`);
    return { ...definition, load, loadBadge: badges[file.replace(/\.route\.ts$/, '.badge.tsx')] };
  });
}

export function discoverPages(): Page[] {
  return collectPages(
    import.meta.glob<Definition>('./strands/*/*.route.ts', { eager: true, import: 'default' }),
    import.meta.glob<PageModule>('./strands/*/*.page.tsx'),
    import.meta.glob<Awaited<ReturnType<LoadBadge>>>('./strands/*/*.badge.tsx'),
  );
}

function loadRegistry() {
  try {
    return { pages: discoverPages() };
  } catch (error) {
    return { pages: [], error: error instanceof Error ? error.message : 'Invalid page registry' };
  }
}

export const pageRegistry = loadRegistry();
export const strandPages = pageRegistry.pages;
