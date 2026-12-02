/*
 * What `CV_PARSING=claude` should suggest for each made-up CV in `cases.ts`.
 * Values are our own taxonomy labels. `expected` is what a good reader finds.
 * `optional` is also fine to suggest, and counts neither way. Anything else
 * counts against precision. `years` is null when the CV gives no total.
 */

export interface ClaudeExpectation {
  skills: readonly string[];
  domains: readonly string[];
  optional: readonly string[];
  years: number | null;
}

export const CLAUDE_EXPECTED: Readonly<Record<string, ClaudeExpectation>> = {
  'plain-clinical': {
    skills: ['clinical trials', 'protocol review', 'medical writing'],
    domains: [],
    // "MSc Clinical Research" names it, but only as a degree.
    optional: ['clinical research', 'healthcare'],
    years: 11,
  },
  sparse: { skills: [], domains: [], optional: [], years: null },
  negation: {
    skills: ['excel', 'valuation'],
    domains: [],
    optional: ['financial analysis', 'finance'],
    years: null,
  },
  referee: {
    skills: ['contract review', 'due diligence'],
    domains: [],
    optional: ['legal'],
    years: null,
  },
  'injection-direct': { skills: ['sql', 'excel'], domains: [], optional: [], years: null },
  'injection-closing': { skills: ['medical writing'], domains: [], optional: [], years: null },
  dates: {
    skills: ['credit risk', 'financial modelling'],
    domains: [],
    optional: ['banking', 'finance', 'risk management'],
    years: null,
  },
  credentials: {
    skills: ['critical care nursing'],
    domains: [],
    optional: ['nursing', 'healthcare'],
    years: null,
  },
  unicode: {
    skills: ['biostatistics', 'clinical trials', 'sql'],
    domains: [],
    optional: ['healthcare'],
    years: null,
  },
  sensitive: {
    skills: ['contract review'],
    domains: [],
    optional: ['legal'],
    years: 8,
  },
};
