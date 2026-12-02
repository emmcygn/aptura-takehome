/** Where the legal pages live. Both apps serve the same paths. One list feeds the footer and the pages. */
export const LEGAL_LINKS = [
  { label: 'Privacy notice', href: '/legal/privacy' },
  { label: 'Terms', href: '/legal/terms' },
  { label: 'Cookies', href: '/legal/cookies' },
  { label: 'Accessibility', href: '/legal/accessibility' },
  { label: 'Company and contact', href: '/legal/company' },
  { label: 'Your data', href: '/legal/your-data' },
] as const;

export type LegalPath = (typeof LEGAL_LINKS)[number]['href'];
