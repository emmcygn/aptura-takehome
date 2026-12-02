import type { NavSection } from '@aptura/ui';

/**
 * The ops menu. Every route in `strands/` sits in exactly one item here, so opening any page marks
 * its place in the menu (`nav.test.ts` checks this). See docs/navigation.md for why it is shaped
 * this way.
 */
export const NAV: readonly NavSection[] = [
  {
    // The stuck board is the ops to-do list: experts who need a nudge.
    label: 'Home',
    pages: [{ label: 'Who is stuck', href: '/onboarding', routes: ['/onboarding'] }],
  },
  {
    label: 'Sourcing',
    pages: [
      { label: 'Overview', href: '/sourcing', routes: ['/sourcing'] },
      { label: 'Prospects', href: '/prospects', routes: ['/prospects', '/prospects/$prospectId'] },
      // A tab on /sourcing, not its own route.
      { label: 'Duplicates', href: '/sourcing?tab=duplicates', routes: [] },
      { label: 'Sources and keys', href: '/sources', routes: ['/sources'] },
      {
        label: 'Outreach',
        href: '/outreach',
        routes: [
          '/outreach',
          '/outreach/sequences',
          '/outreach/sequences/$sequenceId',
          '/outreach/templates',
        ],
        tabs: [
          { label: 'Campaigns', href: '/outreach' },
          { label: 'Sequences', href: '/outreach/sequences' },
          { label: 'Templates', href: '/outreach/templates' },
        ],
      },
    ],
  },
  {
    label: 'Pipeline',
    pages: [
      { label: 'Jobs', href: '/jobs', routes: ['/jobs', '/jobs/$jobId', '/jobs/$jobId/quiz'] },
      {
        label: 'Experts in review',
        href: '/applicants',
        // Offers are sent from an application, so they live with the review.
        routes: ['/applicants', '/applicants/$applicationId', '/applications/$applicationId/offer'],
      },
      {
        label: 'Assessments',
        href: '/assessments',
        routes: ['/assessments', '/assessments/held'],
        tabs: [
          { label: 'Library', href: '/assessments' },
          { label: 'Held results', href: '/assessments/held' },
        ],
      },
    ],
  },
  {
    label: 'Projects',
    pages: [
      {
        label: 'Projects',
        href: '/projects',
        routes: [
          '/projects',
          '/projects/$projectId',
          '/projects/$projectId/staffing',
          '/matching/$projectId',
        ],
      },
      { label: 'Bring back', href: '/bring-back', routes: ['/bring-back'] },
    ],
  },
  {
    label: 'Experts',
    pages: [
      {
        label: 'Expert search',
        href: '/search',
        // /experts is not finished, so nothing links to it, but it still has a home.
        routes: ['/search', '/experts', '/experts/$expertId', '/profiles/experts/$expertId'],
      },
    ],
  },
  {
    label: 'Quality',
    pages: [
      {
        label: 'Reviews',
        href: '/quality',
        routes: ['/quality', '/quality/reviews/$assignmentId', '/quality/restaff'],
      },
      {
        label: 'Rubrics',
        href: '/quality/rubrics',
        routes: ['/quality/rubrics', '/quality/rubrics/$rubricId'],
      },
      { label: 'Eval', href: '/quality/eval', routes: ['/quality/eval'] },
    ],
  },
  { label: 'Payouts', pages: [{ label: 'Payouts', href: '/payouts', routes: ['/payouts'] }] },
  {
    label: 'Internal tools',
    pages: [{ label: 'About this demo', href: '/about-demo', routes: ['/about-demo'] }],
  },
];

/** Old links that moved. Each key is a path, with a `#hash` if the old link used one. */
export const REDIRECTS: Readonly<Record<string, string>> = {};
