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
