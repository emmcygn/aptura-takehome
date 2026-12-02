import { isDeepStrictEqual } from 'node:util';
import { RATE_UNITS } from '@aptura/db/enums';
import { z } from 'zod';
import type { OfferTermsForContract } from '../../contracts/provider-work.js';
import { agreedTermsText, pickTerms } from '../../core/pipeline/terms.js';
import { hasAgreementText } from './agreement-text.js';

/*
 * The master services agreement. Its full text is built once, when the contract
 * is reserved, from the pinned template version and the saved terms. It is kept
 * in `merge_data`, so later changes to wording, offers or the expert's details
 * can't alter it.
 */

const OFFERS_HEADING = 'Offer terms when signed';
const NO_OFFERS = 'No offer terms were active when this agreement was created.';
const KEPT_SEPARATELY = 'Terms you accept in other offers or invitations are kept separately.';

const offerTermsSchema = z.array(
  z.strictObject({
    offerId: z.uuid(),
    terms: z.strictObject({
      rateMinor: z.int().nonnegative(),
      currency: z.string().regex(/^[A-Z]{3}$/),
      rateUnit: z.enum(RATE_UNITS),
      hoursPerWeek: z.int().nullable(),
      startsOn: z.iso.date().nullable(),
    }),
  }),
);

/** The text fields are the ones a template can use. */
const textFields = {
  effective_date: z.iso.date(),
  legal_name: z.string().min(1),
  country: z.string().min(1),
  pay_terms: z.string(),
  signer_name: z.string().min(1),
};

const msaDataSchema = z.strictObject({
  ...textFields,
  signer_email: z.string().min(1),
  offer_terms: offerTermsSchema,
  /** Exactly what the expert is shown and signs. */
  contract_text: z.string().min(1),
});

export type MsaData = z.infer<typeof msaDataSchema>;

/** The template uses an unknown field, or one that is not closed. */
export class UnusableTemplateError extends Error {
  constructor() {
    super('The agreement template cannot be used');
    this.name = 'UnusableTemplateError';
  }
}

/** Throws `UnusableTemplateError` if the template can't be filled in. */
export function buildMsaData(input: {
  body: string;
  effectiveDate: string;
  legalName: string;
  country: string;
  email: string;
  offerTerms: readonly OfferTermsForContract[];
}): MsaData {
  const offerTerms = inOrder(input.offerTerms);
  const text = {
    effective_date: input.effectiveDate,
    legal_name: input.legalName,
    country: input.country,
    pay_terms: `Any pay terms are listed under “${OFFERS_HEADING}”.`,
    signer_name: input.legalName,
  } satisfies Record<keyof typeof textFields, string>;
  const offers = offerTerms.map(({ terms }) => agreedTermsText(terms));
  return msaDataSchema.parse({
    ...text,
    signer_email: input.email,
    offer_terms: offerTerms,
    contract_text: [
      fillMsaTemplate(input.body, text),
      OFFERS_HEADING,
      ...(offers.length === 0 ? [NO_OFFERS] : offers),
      KEPT_SEPARATELY,
    ].join('\n\n'),
  });
}

type TextFields = { readonly [Name in keyof typeof textFields]: string };

/**
 * The template with its fields filled in, before any offer terms are added.
 * Saved data gives the same text again. Throws `UnusableTemplateError` if it
 * can't be filled in.
 */
export function fillMsaTemplate(body: string, data: TextFields): string {
  const fields = new Map<string, string>([
    ['effective_date', data.effective_date],
    ['legal_name', data.legal_name],
    ['country', data.country],
    ['pay_terms', data.pay_terms],
    ['signer_name', data.signer_name],
  ]);
  const pattern = /\{\{([^{}]*)\}\}/g;
  if (/\{\{|\}\}/.test(body.replace(pattern, ''))) throw new UnusableTemplateError();
  // One pass, so a value that looks like a field is never filled in.
  const filled = body.replace(pattern, (_match, name: string) => {
    const value = fields.get(name.trim());
    if (value === undefined) throw new UnusableTemplateError();
    return value;
  });
  return cleanText(filled);
}

/** The line endings and ends of every agreement text. */
function cleanText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

function inOrder(offerTerms: readonly OfferTermsForContract[]) {
  return offerTermsSchema
    .parse(offerTerms.map(({ offerId, terms }) => ({ offerId, terms: pickTerms(terms) })))
    .sort((a, b) => (a.offerId < b.offerId ? -1 : a.offerId === b.offerId ? 0 : 1));
}

/** Whether saved contract data is for exactly these offers and terms. */
export function hasSameTerms(
  mergeData: unknown,
  offerTerms: readonly OfferTermsForContract[],
): boolean {
  const saved = msaDataSchema.safeParse(mergeData);
  return saved.success && isDeepStrictEqual(saved.data.offer_terms, inOrder(offerTerms));
}

/** The signer comes from the same saved data as the agreement's text. */
export function readSigner(mergeData: unknown): { name: string; email: string } {
  const { signer_name: name, signer_email: email } = msaDataSchema.parse(mergeData);
  return { name, email };
}

/**
 * The saved text, as plain text for the PDF and as HTML for the page. Both come
 * from one cleaned text. Throws if the saved data is not complete.
 */
export function renderMsa(mergeData: unknown): { contractText: string; html: string } {
  const contractText = cleanText(msaDataSchema.parse(mergeData).contract_text);
  return { contractText, html: `<pre>${escapeHtml(contractText)}</pre>` };
}

/**
 * Whether saved data starts with its own template's text, filled in from the
 * saved fields, and that text says something. See `hasAgreementText`.
 */
export function hasTemplateText(body: string, mergeData: unknown): boolean {
  const data = msaDataSchema.parse(mergeData);
  let filled: string;
  try {
    filled = fillMsaTemplate(body, data);
  } catch (error) {
    if (error instanceof UnusableTemplateError) return false;
    throw error;
  }
  return (
    hasAgreementText({ template: body, filled }) &&
    cleanText(data.contract_text).startsWith(`${filled}\n\n`)
  );
}

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}
