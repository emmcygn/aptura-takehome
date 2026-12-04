/** The one placeholder contact used across the demo. It is intentionally not actionable. */
export const DEMO_CONTACT = {
  email: 'experts@aptura.example',
  label: 'experts@aptura.example (demo placeholder; not monitored)',
  note: 'Support and data requests are unavailable in this demo; experts@aptura.example is a placeholder and is not monitored.',
} as const;
export const CONTACT_EMAIL = DEMO_CONTACT.email;
export const CONTACT_LABEL = DEMO_CONTACT.label;
export const DEMO_CONTACT_NOTE = DEMO_CONTACT.note;
/** Where data requests go: access, export and erasure. The same placeholder inbox for now. */
export const PRIVACY_EMAIL = CONTACT_EMAIL;

/** Marked placeholders. A solicitor and the company secretary fill these in. */
export const COMPANY = {
  name: 'Aptura Ltd (placeholder)',
  number: 'TBC',
  office: 'TBC',
} as const;

/** The company line shown in every footer and on `/legal/company`. */
export const COMPANY_LINE = `${COMPANY.name}, company no. ${COMPANY.number}, registered office ${COMPANY.office}`;
