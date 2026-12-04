import type { NavSection } from '@aptura/ui';

/** The demo's four daily destinations stay visible; the broader product remains under More. */
export const NAV: readonly NavSection[] = [
  {
    label: 'Projects',
    pages: [
      {
        label: 'Projects',
        href: '/projects',
        routes: [
          '/projects',
          '/projects/$projectId',
          '/projects/$projectId/pipeline',
          '/projects/$projectId/staffing',
          '/matching/$projectId',
        ],
      },
    ],
  },
  {
    label: 'Who is stuck',
    pages: [{ label: 'Who is stuck', href: '/onboarding', routes: ['/onboarding'] }],
  },
  {
    label: 'Experts',
    pages: [
      {
        label: 'Experts',
        href: '/search',
        routes: ['/search', '/experts', '/experts/$expertId', '/profiles/experts/$expertId'],
      },
    ],
  },
  {
    label: 'Payouts',
    pages: [{ label: 'Payouts', href: '/payouts', routes: ['/payouts'] }],
  },
  {
    label: 'More',
    pages: [
      { label: 'Sourcing overview', href: '/sourcing', routes: ['/sourcing'] },
      { label: 'Prospects', href: '/prospects', routes: ['/prospects', '/prospects/$prospectId'] },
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
      { label: 'Jobs', href: '/jobs', routes: ['/jobs', '/jobs/$jobId', '/jobs/$jobId/quiz'] },
      {
        label: 'Experts in review',
        href: '/applicants',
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
      { label: 'Bring back', href: '/bring-back', routes: ['/bring-back'] },
      {
        label: 'Quality reviews',
        href: '/quality',
        routes: ['/quality', '/quality/reviews/$assignmentId', '/quality/restaff'],
      },
      {
        label: 'Quality rubrics',
        href: '/quality/rubrics',
        routes: ['/quality/rubrics', '/quality/rubrics/$rubricId'],
      },
      { label: 'Quality eval', href: '/quality/eval', routes: ['/quality/eval'] },
      { label: 'About this demo', href: '/about-demo', routes: ['/about-demo'] },
    ],
  },
];

export const REDIRECTS: Readonly<Record<string, string>> = {};
