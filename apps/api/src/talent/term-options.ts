import { displayTerm } from './display.js';
import { TERMS } from './taxonomy/index.js';

const named = (kind: 'skill' | 'domain') =>
  TERMS.filter((term) => term.kind === kind)
    .map(({ label }) => label)
    .sort();

/** Every skill and field that can be added or used in a rule, by its standard name. */
export const termOptions: { skills: string[]; domains: string[] } = {
  skills: named('skill'),
  domains: named('domain'),
};

/**
 * How to show each term, such as "Clinical trials" or "SQL". Only the case changes, so pages
 * still check and send the stored term.
 */
export const termLabels: Record<string, string> = Object.fromEntries(
  [...termOptions.skills, ...termOptions.domains].map((term) => [term, displayTerm(term)]),
);
