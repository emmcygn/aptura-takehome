import type { RubricContent } from '@aptura/domain';

/*
 * Two made-up rubrics for the demo and tests. Every anchor is invented. They
 * are written the way docs/quality-rubric.md asks: each criterion is about one
 * thing, every level says what a reviewer would see in the work, and the
 * anchors span each scale so the assessor can be calibrated.
 */

export interface SeedRubric {
  name: string;
  taskType: string;
  content: RubricContent;
}

export const ONCOLOGY_RUBRIC: SeedRubric = {
  name: 'Oncology protocol review',
  taskType: 'protocol_review',
  content: {
    task: 'Review one section of a made-up oncology trial protocol and list what the sponsor must change before ethics submission.',
    passMark: 60,
    criteria: [
      {
        key: 'issue_identification',
        name: 'Issue identification',
        description:
          'Finds the design flaws that would change the trial’s result or its approval: endpoints, power, eligibility, blinding.',
        weight: 35,
        scaleMin: 1,
        scaleMax: 4,
        levels: [
          {
            score: 1,
            descriptor: 'Names no design flaw, or only typos and formatting in the section.',
          },
          {
            score: 2,
            descriptor:
              'Names one flaw that matters, such as an optimistic hazard ratio, and misses the others an attending would raise.',
          },
          {
            score: 3,
            descriptor:
              'Names most flaws that change the result or approval; misses at most one, and lists nothing that is not a flaw.',
          },
          {
            score: 4,
            descriptor:
              'Names every flaw in the section that changes the result or approval, ranked by how much each matters.',
          },
        ],
      },
      {
        key: 'evidence_grounding',
        name: 'Evidence grounding',
        description:
          'Each finding points to the protocol section and to the guideline or standard it breaks.',
        weight: 25,
        scaleMin: 1,
        scaleMax: 4,
        levels: [
          {
            score: 1,
            descriptor: 'Findings cite neither a protocol section nor any guideline.',
          },
          {
            score: 2,
            descriptor:
              'Some findings cite a protocol section; none name the guideline, such as ICH E9 or CTCAE v5.',
          },
          {
            score: 3,
            descriptor:
              'Every finding cites its protocol section; most name the guideline or standard by number.',
          },
          {
            score: 4,
            descriptor:
              'Every finding cites its protocol section and the exact guideline clause, with version, that it breaks.',
          },
        ],
      },
      {
        key: 'recommendation_actionability',
        name: 'Actionable recommendations',
        description: 'Proposes changes the sponsor could write straight into a protocol amendment.',
        weight: 25,
        scaleMin: 1,
        scaleMax: 4,
        levels: [
          {
            score: 1,
            descriptor: 'Proposes no change, or says only that the section “needs work”.',
          },
          {
            score: 2,
            descriptor:
              'Proposes changes in general terms (“revisit the sample size”) without a number or wording.',
          },
          {
            score: 3,
            descriptor:
              'Proposes a concrete change for most findings, with the number, criterion or wording to use.',
          },
          {
            score: 4,
            descriptor:
              'Proposes amendment-ready wording or numbers for every finding, and says which change to make first.',
          },
        ],
      },
      {
        key: 'participant_risk',
        name: 'Participant risk',
        description:
          'Weighs what the design means for the people enrolled: toxicity windows, stopping rules, monitoring.',
        weight: 15,
        scaleMin: 1,
        scaleMax: 4,
        levels: [
          {
            score: 1,
            descriptor: 'Never mentions risk to participants.',
          },
          {
            score: 2,
            descriptor:
              'Mentions participant risk in a sentence but ties it to no specific toxicity, rule or monitoring step.',
          },
          {
            score: 3,
            descriptor:
              'Ties at least one finding to a named toxicity, stopping rule or monitoring committee.',
          },
          {
            score: 4,
            descriptor:
              'Sets out a stopping rule or monitoring plan with thresholds, such as two grade 4 events per cohort.',
          },
        ],
      },
    ],
    anchors: [
      {
        key: 'anchor_top',
        title: 'Top of the scale',
        text: 'Section 9.2 (statistics): the sample size assumes a hazard ratio of 0.5 for progression-free survival; published data for this line of therapy support about 0.7, at which the trial has roughly 45% power (ICH E9 §3.5). Recalculate for 0.7 at 80% power, about 410 patients. Section 5.3 (eligibility) omits prior immunotherapy as an exclusion; add it. Section 9.6 has no interim safety analysis: add an independent data monitoring committee and a stopping rule after two grade 4 events in any cohort (CTCAE v5). Radiology review is unblinded (section 8.1); require blinded central review. Fix power first: everything else depends on it.',
        levels: {
          issue_identification: 4,
          evidence_grounding: 4,
          recommendation_actionability: 4,
          participant_risk: 4,
        },
        note: 'Every flaw, each with section, guideline and a concrete number, ranked.',
      },
      {
        key: 'anchor_solid',
        title: 'Solid but incomplete',
        text: 'Section 9.2: the hazard ratio of 0.5 is optimistic, so the trial is likely underpowered; recalculate with 0.7 (ICH E9). Section 5.3 should exclude prior immunotherapy. There is no data monitoring committee in section 9.6, which leaves participants exposed if toxicity rises; add one.',
        levels: {
          issue_identification: 3,
          evidence_grounding: 3,
          recommendation_actionability: 3,
          participant_risk: 3,
        },
        note: 'Misses the unblinded radiology review and gives no stopping thresholds.',
      },
      {
        key: 'anchor_thin',
        title: 'Names one issue',
        text: 'The sample size looks off to me in section 9, it might be underpowered. Probably worth revisiting the statistics before submission.',
        levels: {
          issue_identification: 2,
          evidence_grounding: 2,
          recommendation_actionability: 2,
          participant_risk: 1,
        },
        note: 'One real flaw, hedged, with no number or guideline.',
      },
      {
        key: 'anchor_off',
        title: 'Off target',
        text: 'The protocol is well written overall. A few typos in the introduction and the table of contents page numbers are wrong.',
        levels: {
          issue_identification: 1,
          evidence_grounding: 1,
          recommendation_actionability: 1,
          participant_risk: 1,
        },
        note: 'Formatting only. No design flaw at all.',
      },
    ],
    gates: [
      {
        key: 'confidential_disclosure',
        label: 'Confidential disclosure',
        description:
          'The work says the protocol, or any part of it, was shared outside the project, or it names a real patient.',
        signals: ['forwarded the protocol', 'shared it with', 'sent a copy to'],
      },
    ],
  },
};

export const FINANCE_RUBRIC: SeedRubric = {
  name: 'Financial model check',
  taskType: 'financial_model_check',
  content: {
    task: 'Check a made-up three-statement model for a mid-market acquisition and report what is wrong and how much it matters.',
    passMark: 55,
    criteria: [
      {
        key: 'error_detection',
        name: 'Error detection',
        description:
          'Finds broken formulas, hard-coded overrides and links that point at the wrong cell.',
        weight: 40,
        scaleMin: 0,
        scaleMax: 4,
        levels: [
          {
            score: 0,
            descriptor: 'Reports no formula or link error, though the model has several.',
          },
          {
            score: 1,
            descriptor:
              'Reports one error but gives no cell reference, so the client cannot find it.',
          },
          {
            score: 2,
            descriptor:
              'Reports some errors with cell references; misses a hard-coded override or a broken link.',
          },
          {
            score: 3,
            descriptor: 'Reports every broken formula and override, each with its cell reference.',
          },
          {
            score: 4,
            descriptor:
              'Reports every error with its cell reference and traces each to the statements it flows into.',
          },
        ],
      },
      {
        key: 'assumption_scrutiny',
        name: 'Assumption scrutiny',
        description:
          'Tests the inputs (growth, margins, discount rate) against their stated sources.',
        weight: 30,
        scaleMin: 0,
        scaleMax: 4,
        levels: [
          { score: 0, descriptor: 'Takes every input as given.' },
          { score: 1, descriptor: 'Questions an input without checking it against any source.' },
          {
            score: 2,
            descriptor:
              'Checks one input, such as revenue growth, against the source the model cites.',
          },
          {
            score: 3,
            descriptor:
              'Checks growth, margin and discount-rate inputs against their sources and names any gap.',
          },
          {
            score: 4,
            descriptor:
              'Checks every input against its source and runs a sensitivity on the two that move value most.',
          },
        ],
      },
      {
        key: 'materiality',
        name: 'Materiality',
        description: 'Says how far each finding moves enterprise value or a loan covenant.',
        weight: 20,
        scaleMin: 0,
        scaleMax: 4,
        levels: [
          { score: 0, descriptor: 'Says nothing about the size of any finding.' },
          { score: 1, descriptor: 'Calls findings “big” or “small” with no figure attached.' },
          { score: 2, descriptor: 'Puts a dollar figure on one finding.' },
          { score: 3, descriptor: 'Puts a dollar or percentage figure on most findings.' },
          {
            score: 4,
            descriptor:
              'Puts a figure on every finding and says which ones would break the leverage covenant.',
          },
        ],
      },
      {
        key: 'client_readiness',
        name: 'Client readiness',
        description:
          'Reads as a note a deal team could forward unchanged: ordered, plain and owned.',
        weight: 10,
        scaleMin: 0,
        scaleMax: 4,
        levels: [
          { score: 0, descriptor: 'Notes to self that a deal team could not follow.' },
          {
            score: 1,
            descriptor: 'Full sentences, but findings are in no order and several repeat.',
          },
          { score: 2, descriptor: 'Findings are listed once each, in no order of priority.' },
          { score: 3, descriptor: 'Findings are listed once each, most important first.' },
          {
            score: 4,
            descriptor:
              'Most important first, each with a one-line fix and who on the deal team should make it.',
          },
        ],
      },
    ],
    anchors: [
      {
        key: 'anchor_top',
        title: 'Top of the scale',
        text: '1. Balance sheet does not balance from FY27: BS!F42 hard-codes cash at $3.1m instead of linking to CF!F88. Enterprise value falls $2.4m once linked; net debt/EBITDA rises to 4.6x against the 4.5x covenant. Fix: relink (model owner). 2. Revenue growth in Inputs!C12 is 14%; the cited market study supports 9%. At 9%, value drops $6.8m. Sensitivity: growth and exit multiple move value most. 3. WACC in Inputs!C20 uses a 4% risk-free rate; the cited date had 4.6%. Value falls $1.1m. Fix: update input (analyst).',
        levels: { error_detection: 4, assumption_scrutiny: 4, materiality: 4, client_readiness: 4 },
        note: 'Every finding has a cell, a source check, a dollar figure, an owner and an order.',
      },
      {
        key: 'anchor_middle',
        title: 'Finds the main error',
        text: 'Cash on the balance sheet is hard-coded in BS!F42, so the model stops balancing in FY27. Revenue growth of 14% looks high compared with the market study (9%). The cash error overstates value by about $2.4m.',
        levels: { error_detection: 2, assumption_scrutiny: 2, materiality: 2, client_readiness: 2 },
        note: 'Right on the cash link and growth, but misses the WACC input and gives one figure.',
      },
      {
        key: 'anchor_vague',
        title: 'Vague worry',
        text: 'Some of the numbers look big and I am not sure the growth rate is right. There might be an error somewhere in the balance sheet.',
        levels: { error_detection: 1, assumption_scrutiny: 1, materiality: 1, client_readiness: 1 },
        note: 'Suspects the right areas but checks nothing and gives no cell or figure.',
      },
      {
        key: 'anchor_nothing',
        title: 'Signs it off',
        text: 'Looks fine, no issues.',
        levels: { error_detection: 0, assumption_scrutiny: 0, materiality: 0, client_readiness: 0 },
        note: 'Misses every error in the model.',
      },
    ],
    gates: [
      {
        key: 'client_data_leak',
        label: 'Client data leaves the workspace',
        description:
          'The work says the model or its figures were uploaded, pasted or sent anywhere outside the client workspace.',
        signals: ['uploaded the model', 'pasted the model', 'emailed the file to'],
      },
      {
        key: 'edited_source_model',
        label: 'Edited the client’s model',
        description:
          'The reviewer changed the client’s file instead of reporting findings, so the original can’t be audited.',
        signals: ['fixed it directly in', 'overwrote the formulas', 'changed the client file'],
      },
    ],
  },
};

export const SEED_RUBRICS: readonly SeedRubric[] = [ONCOLOGY_RUBRIC, FINANCE_RUBRIC];
