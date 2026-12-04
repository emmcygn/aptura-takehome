import type { TemplateKey, TemplateVars } from './catalog.js';

/** Made-up sample vars for every template: rendering tests and the test-send script. */
export const SAMPLE_VARS: { [K in TemplateKey]: TemplateVars<K> } = {
  'outreach.first_touch': {
    firstName: 'Lena',
    headline: 'a medical oncologist',
    inviteUrl: 'http://localhost:5173/sign-up?invite=SAMPLE-TOKEN',
    unsubscribeUrl: 'http://localhost:4000/unsubscribe/SAMPLE-TOKEN',
  },
  'expert.welcome': { firstName: 'Lena', profileUrl: 'http://localhost:5173/profile' },
  'assessment.result': {
    firstName: 'Lena',
    jobTitle: 'Protocol deviation reviewer',
    passed: true,
    scorePercent: 92,
    applicationUrl: 'http://localhost:5173/applications/00000000-0000-4000-8000-000000000001',
  },
  'offer.sent': {
    firstName: 'Lena',
    jobTitle: 'Protocol deviation reviewer',
    projectName: 'Oncology trial protocol review',
    pay: { rateMinor: 9_500, currency: 'GBP', rateUnit: 'hour' },
    respondBy: '2026-12-09',
    offerUrl: 'http://localhost:5173/offers/00000000-0000-4000-8000-000000000002',
  },
  'expert.nudge': {
    firstName: 'Lena',
    jobTitle: 'Protocol deviation reviewer',
    message: 'Your identity check has not been finished yet.',
    actionLabel: 'Finish onboarding',
    actionUrl: 'http://localhost:5173/onboarding',
  },
  'expert.call_invite': {
    firstName: 'Lena',
    projectName: 'Oncology trial protocol review',
    title: 'Project kickoff',
    whenText: 'Tuesday 8 December 2026 at 10:00 UTC',
    joinUrl: 'https://meet.example.test/project-kickoff',
    callUrl: 'http://localhost:5173/home#calls',
    googleCalendarUrl:
      'https://calendar.google.com/calendar/render?action=TEMPLATE&text=Project+kickoff',
  },
  'project.invited': {
    firstName: 'Lena',
    projectName: 'Oncology trial protocol review',
    pay: { rateMinor: 9_500, currency: 'GBP', rateUnit: 'hour' },
    message: 'Your review notes on the last trial were the clearest we had.',
    expiresOn: '2026-12-16',
    inviteUrl: 'http://localhost:5173/projects',
    roleTitle: 'Protocol deviation reviewer',
    roleSummary:
      'Review phase II oncology protocols and flag deviations that affect patient safety.',
    domains: ['Oncology', 'Clinical trials'],
    hoursPerWeek: 10,
    startsOn: '2027-01-10',
    endsOn: '2027-03-10',
  },
  'expert.reactivation': {
    firstName: 'Lena',
    projectName: 'Oncology trial protocol review',
    pastProjectName: 'Clinical evidence review',
    pay: { rateMinor: 9_500, currency: 'GBP', rateUnit: 'hour' },
    inviteUrl: 'http://localhost:5173/projects',
    fitReasons: [
      'you know Clinical trials and Oncology',
      'reviewers rated your work on Clinical evidence review among the strongest',
    ],
    roleTitle: 'Protocol deviation reviewer',
    domains: ['Oncology'],
    startsOn: '2027-01-10',
  },
  'payout.sent': {
    firstName: 'Lena',
    amountMinor: 125_050,
    currency: 'GBP',
    invoiceNumber: 'APT-SB-2026-0001',
    invoiceUrl: 'http://localhost:5173/payments/invoices/APT-SB-2026-0001',
  },
};
