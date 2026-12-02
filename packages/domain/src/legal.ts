/**
 * Every version of the expert terms and privacy notice that has been shown at sign-up, oldest
 * first. Event payloads hold lower-case identifiers only, so a version is an identifier, not a
 * date. Add a new entry whenever the wording changes; never remove one, because old sign-up
 * events still name it.
 */
export const TERMS_VERSIONS = ['terms_2026_12_draft_1'] as const;
export const PRIVACY_VERSIONS = ['privacy_2026_12_draft_1'] as const;

export type TermsVersion = (typeof TERMS_VERSIONS)[number];
export type PrivacyVersion = (typeof PRIVACY_VERSIONS)[number];

/** The versions the app shows now. The server refuses a sign-up that names any other. */
export const CURRENT_TERMS_VERSION: TermsVersion = 'terms_2026_12_draft_1';
export const CURRENT_PRIVACY_VERSION: PrivacyVersion = 'privacy_2026_12_draft_1';
