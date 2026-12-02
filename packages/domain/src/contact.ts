/** Placeholder address for the demo. Replace before launch: see the legal draft pages. */
export const CONTACT_EMAIL = 'experts@aptura.example';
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

/** A `mailto:` link for a data request. */
export const DATA_REQUEST_HREF = `mailto:${PRIVACY_EMAIL}?subject=${encodeURIComponent('Data request')}`;
