/**
 * Words in the reviewed term list that are written in capitals, such as "SQL". Taken from the
 * list's own terms and aliases, plus ESG and KYC, which ops use. Add new ones here.
 */
const ACRONYMS = new Set([
  'aml',
  'bi',
  'c++',
  'cpp',
  'dcf',
  'esg',
  'gcp',
  'gdpr',
  'ibm',
  'icd',
  'ich',
  'ifrs',
  'ip',
  'js',
  'kyc',
  'lbo',
  'm&a',
  'pk',
  'r',
  'sas',
  'spss',
  'sql',
  'vba',
]);

/**
 * How a skill or field is shown to people: sentence case, with known acronyms in capitals, as in
 * "Clinical trials" or "IP law". Only whole words between spaces or hyphens can be acronyms.
 * It's only for display. Saved values, filters and what the pages send keep the stored term.
 */
export function displayTerm(term: string): string {
  const words = term.replace(/[^\s-]+/g, (word) =>
    ACRONYMS.has(word) ? word.toUpperCase() : word,
  );
  return words.charAt(0).toUpperCase() + words.slice(1);
}
