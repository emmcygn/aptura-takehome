import type { NavSection } from '@aptura/ui';

/**
 * The expert menu. Every route in `strands/` sits in exactly one item here, so opening any page
 * marks its place in the menu (`nav.test.ts` checks this). See docs/navigation.md.
 */
export const NAV: readonly NavSection[] = [
  {
    label: 'Home',
    // /welcome is where an outreach invite lands before Home, so it counts as Home.
    pages: [{ label: 'Home', href: '/home', routes: ['/home', '/welcome'] }],
  },
  {
    label: 'Opportunities',
    pages: [
      {
        label: 'Opportunities',
        href: '/opportunities',
        routes: ['/opportunities', '/opportunities/$jobId'],
      },
    ],
  },
  {
    label: 'My work',
    pages: [
      {
        label: 'Applications',
        href: '/applications',
        routes: ['/applications', '/applications/$applicationId'],
      },
      { label: 'Onboarding', href: '/onboarding', routes: ['/onboarding'] },
      { label: 'Projects and invites', href: '/projects', routes: ['/projects'] },
      {
        label: 'Assessments',
        href: '/assessments',
        routes: [
          '/assessments',
          '/assessments/$attemptId',
          '/assessments/$attemptId/result',
          '/assessments/$attemptId/review',
          '/assessments/start/project/$projectId/$assessmentId',
          '/assessments/start/step/$applicationStepId',
        ],
      },
    ],
  },
  {
    label: 'Payments',
    pages: [
      { label: 'Payments', href: '/payments', routes: ['/payments', '/payments/$invoiceId'] },
    ],
  },
  {
    label: 'Profile',
    pages: [
      {
        label: 'Profile',
        href: '/profile',
        routes: ['/profile', '/profile/availability', '/profile/contact', '/profile/id-check'],
        tabs: [
          { label: 'Details', href: '/profile' },
          { label: 'Availability', href: '/profile/availability' },
          { label: 'Contact', href: '/profile/contact' },
          { label: 'ID check', href: '/profile/id-check' },
        ],
      },
    ],
  },
];

/**
 * Old links that moved. Each key is a path, with a `#hash` if the old link used one. Availability
 * and contact preferences were sections of /profile, and emails and to-dos linked to them.
 */
export const REDIRECTS: Readonly<Record<string, string>> = {
  '/profile#availability': '/profile/availability',
  '/profile#contact-preferences': '/profile/contact',
};
