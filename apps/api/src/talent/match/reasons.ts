import type { RankReason } from '@aptura/ports';
import { displayTerm as label } from '../display.js';
import type { FactSource } from '../types.js';
import type { Contribution, MatchScore } from './score.js';

/** Only for facts that earned points. A gap never says what else is on the profile. */
function provenance(source: FactSource | null): string {
  return source?.origin === 'expert'
    ? 'Added by the expert, not checked by Aptura'
    : 'Confirmed by the expert, not checked by Aptura';
}

const outcomes = {
  completed: 'Completed the work',
  project_ended: 'Worked until the project ended',
  active: 'Working on it now',
  performance: 'Assignment ended for performance',
} satisfies Record<Extract<Contribution, { kind: 'past_project' }>['detail']['outcome'], string>;

/** Assessment titles by ID. Ops writes them, so they are safe to show to ops. */
export type AssessmentTitles = Readonly<Record<string, string>>;

const SCORE_KEY = 'past_scores:';

/** Adds the assessment's title, so results for different assessments don't look the same. */
function withTitle(base: string, key: string, titles: AssessmentTitles): string {
  const id = key.startsWith(SCORE_KEY) ? key.slice(SCORE_KEY.length) : null;
  const title = id !== null && Object.hasOwn(titles, id) ? titles[id] : undefined;
  return title === undefined ? base : `${base}: ${title}`;
}

function reason(
  { kind, key, detail, points: weight, source }: Contribution,
  titles: AssessmentTitles,
): RankReason {
  switch (kind) {
    case 'skill_exact':
    case 'domain_exact':
    case 'skill_narrower':
    case 'domain_narrower':
    case 'skill_related':
    case 'domain_related': {
      const held = label(detail.held);
      // Repeating the label would say nothing new. Another spelling still shows what was entered.
      const match = kind.endsWith('_narrower')
        ? `${held} is more specific`
        : kind.endsWith('_related')
          ? `${held} is related`
          : detail.held === detail.required
            ? 'Exact match'
            : held;
      return {
        label: label(detail.required),
        detail: `${match}. ${provenance(source)}`,
        weight,
      };
    }
    case 'gap_skill':
    case 'gap_domain':
      return {
        label: label(detail.required),
        detail: kind === 'gap_skill' ? 'No matching skill' : 'No matching field',
        weight,
      };
    case 'experience':
      return {
        label: 'Experience',
        detail: `${detail.years} years against the ${detail.target}-year target. ${provenance(source)}`,
        weight,
      };
    case 'gap_experience':
      return {
        label: 'Experience',
        detail: `Years of experience aren’t confirmed for the ${detail.target}-year target`,
        weight,
      };
    case 'neutral_scores':
      return {
        label: 'Past scores',
        detail: detail.noAssessments
          ? 'No assessments for this project. Neutral score.'
          : 'Neutral baseline for past scores',
        weight,
      };
    case 'past_score':
      return {
        label: withTitle(
          detail.resultKind === 'project_test' ? 'Project test' : 'Assessment',
          key,
          titles,
        ),
        detail: `${detail.score} out of 100 (${detail.status})`,
        weight,
      };
    case 'gap_score_missing':
      return {
        label: withTitle(
          detail.resultKind === 'project_test' ? 'Project test' : 'Assessment',
          key,
          titles,
        ),
        detail: 'Score not recorded',
        weight,
      };
    case 'gap_result_missing':
      return {
        label: withTitle('Past scores', key, titles),
        detail: 'No result recorded',
        weight,
      };
    case 'neutral_projects':
      return {
        label: 'Past projects',
        detail: detail.hasProjects
          ? 'Neutral baseline for past projects'
          : 'No relevant project history. Neutral score.',
        weight,
      };
    case 'past_project':
      return {
        label: 'Past projects',
        detail: `${
          detail.sharedTag === null ? 'This project' : `A project matching ${detail.sharedTag}`
        }. ${outcomes[detail.outcome]}`,
        weight,
      };
  }
}

/** Titles only change the wording. Points come from the match, as before. */
export function toReasons(match: MatchScore, titles: AssessmentTitles = {}): RankReason[] {
  const reasons = [...match.contributions, ...match.gaps].map((entry) => reason(entry, titles));
  const past = match.pastPerformance;
  if (past !== undefined && past !== null) {
    reasons.push({
      label: 'Past performance',
      detail:
        past.boost > 0
          ? `${past.reason}. Ranked ${past.boost} points higher; the score shown is unchanged.`
          : past.reason,
      weight: past.boost,
    });
  }
  return reasons;
}
