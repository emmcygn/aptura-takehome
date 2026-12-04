export type PracticeItem = {
  id: string;
  prompt: string;
  files: string;
  modelWouldFail: boolean;
  reasoning: string;
};

export type PracticeSet = {
  id: 'finance' | 'general';
  title: string;
  items: readonly PracticeItem[];
};

const finance: PracticeSet = {
  id: 'finance',
  title: 'Financial-model review practice',
  items: [
    {
      id: 'terminal-value',
      prompt:
        'Review a DCF in which the terminal value uses next year’s free cash flow, but the terminal growth rate is higher than the long-term nominal growth assumption. Decide whether the conclusion can be trusted and explain the material issue.',
      files:
        'An Excel workbook with forecasts, a valuation tab and a short note listing the analyst’s assumptions.',
      modelWouldFail: false,
      reasoning:
        'A current model can usually trace the terminal-value formula and flag an implausible growth assumption when the workbook is clearly laid out.',
    },
    {
      id: 'wacc-sources',
      prompt:
        'Update WACC using a debt spread from a credit report, a country-risk premium from a PDF appendix and the latest capital structure in the workbook. Reconcile every input to its source.',
      files:
        'An Excel model, a 70-page credit report PDF and a market-data PDF with several similarly named tables.',
      modelWouldFail: true,
      reasoning:
        'The hard part is choosing the right dated figures across inconsistent sources and leaving an auditable trail; current models often select a plausible but wrong input.',
    },
    {
      id: 'circular-reference',
      prompt:
        'Repair a circular reference between interest expense, cash flow and debt repayment without changing the intended financing policy or hiding the warning with iterative calculation.',
      files:
        'A multi-sheet Excel model with existing formulas, named ranges, debt schedules and scenario switches.',
      modelWouldFail: true,
      reasoning:
        'Repairing the loop safely requires understanding the model’s intended mechanics and checking downstream behaviour, not just replacing one formula.',
    },
    {
      id: 'sensitivity-check',
      prompt:
        'Check whether a two-way DCF sensitivity table varies enterprise value correctly across WACC and terminal-growth assumptions, then correct any broken row or column inputs.',
      files: 'An Excel workbook with a standard DCF and one sensitivity table on the summary tab.',
      modelWouldFail: false,
      reasoning:
        'This is a bounded formula and data-table check that a current model can usually complete when the inputs and output cell are visible.',
    },
    {
      id: 'model-memo',
      prompt:
        'Write a one-page investment-committee memo that explains why the base-case valuation changed, distinguishes model errors from judgment calls and preserves the existing Word styles.',
      files:
        'A before-and-after Excel model, reviewer comments and a Word memo template with headings, tables and footnotes.',
      modelWouldFail: true,
      reasoning:
        'Current models often produce fluent prose but miss which changes are genuinely decision-relevant or damage the template while editing it.',
    },
  ],
};

const general: PracticeSet = {
  id: 'general',
  title: 'Project-review practice',
  items: [
    {
      id: 'document-edit',
      prompt:
        'Revise a policy document using tracked changes, apply twelve margin comments and keep the table of contents, cross-references and house styles working.',
      files: 'A 35-page Word document, a style guide PDF and a page of reviewer instructions.',
      modelWouldFail: true,
      reasoning:
        'Current models can rewrite the text, but reliable tracked edits and document-wide Word structure are still easy to break.',
    },
    {
      id: 'structured-summary',
      prompt:
        'Summarise a clearly written interview transcript into the five supplied headings, using only facts stated by the speaker.',
      files: 'A ten-page transcript and a one-page response template.',
      modelWouldFail: false,
      reasoning:
        'This is a well-bounded extraction and summarisation task with an explicit structure and a single source.',
    },
    {
      id: 'conflicting-sources',
      prompt:
        'Resolve conflicting dates and owners across meeting notes, a project plan and an email export, then state which source you trusted for each correction.',
      files: 'Three meeting-note documents, a spreadsheet plan and a PDF email export.',
      modelWouldFail: true,
      reasoning:
        'The files do not share one authority, so the reviewer must use context and provenance rather than simply copy the most recent-looking value.',
    },
    {
      id: 'table-cleanup',
      prompt:
        'Standardise a small spreadsheet of supplier records, remove exact duplicates and list rows that still need a person to decide whether they match.',
      files: 'One Excel workbook with 200 rows and written rules for names, dates and identifiers.',
      modelWouldFail: false,
      reasoning:
        'Clear rules and a modest dataset make this a routine transformation, with uncertain matches explicitly left for review.',
    },
    {
      id: 'exception-review',
      prompt:
        'Review customer-support cases against a policy, including two unusual cases where the policy conflicts with an earlier approved exception, and recommend the next action.',
      files: 'A policy PDF, an exception log and twelve case records with attachments.',
      modelWouldFail: true,
      reasoning:
        'Applying precedent to ambiguous exceptions needs careful judgment; current models often flatten the conflict into a confident but unsupported answer.',
    },
  ],
};

export const PRACTICE_SETS = { finance, general } as const;

export function selectPracticeSet(domains: readonly string[]): PracticeSet {
  return domains[0] === 'finance' ? finance : general;
}

export function scorePractice(
  items: readonly PracticeItem[],
  answers: Readonly<Record<string, boolean>>,
): number {
  return items.reduce(
    (matches, item) => matches + (answers[item.id] === item.modelWouldFail ? 1 : 0),
    0,
  );
}
