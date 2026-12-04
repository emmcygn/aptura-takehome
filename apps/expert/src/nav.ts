import type { NavSection } from '@aptura/ui';

/** The three things in the demo story stay visible; every other working route remains under More. */
export const NAV: readonly NavSection[] = [
  {
    label: 'Home',
    pages: [{ label: 'Home', href: '/home', routes: ['/home', '/welcome'] }],
  },
  {
    label: 'Earnings',
    pages: [
      {
        label: 'Earnings',
        href: '/earnings',
        routes: ['/earnings', '/payments', '/payments/$invoiceId'],
      },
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
  {
    label: 'More',
    pages: [
      {
        label: 'Opportunities',
        href: '/opportunities',
        routes: ['/opportunities', '/opportunities/$jobId', '/opportunities/$jobId/practice'],
      },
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
];

export const REDIRECTS: Readonly<Record<string, string>> = {
  '/profile#availability': '/profile/availability',
  '/profile#contact-preferences': '/profile/contact',
};
