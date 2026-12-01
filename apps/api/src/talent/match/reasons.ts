import type { RankReason } from '@aptura/ports';
import type { FactSource } from '../types.js';
import type { Contribution, MatchScore } from './score.js';

function label(tag: string): string {
  return tag.charAt(0).toUpperCase() + tag.slice(1);
}

/** Only for facts that earned points. A gap never says what else is on the profile. */
function provenance(source: FactSource | null): string {
  return source?.origin === 'expert'
    ? 'Added by the expert, not checked by Aptura'
    : 'Confirmed by the expert, not checked by Aptura';
}

const outcomes = {
  completed: 'Completed work',
  project_ended: 'Work ended when the project ended',
  active: 'Active work',
  performance: 'Assignment ended for performance',
} satisfies Record<Extract<Contribution, { kind: 'past_project' }>['detail']['outcome'], string>;

function reason({ kind, detail, points: weight, source }: Contribution): RankReason {
  switch (kind) {
    case 'skill_exact':
    case 'domain_exact':
    case 'skill_narrower':
    case 'domain_narrower':
    case 'skill_related':
    case 'domain_related': {
      const held = label(detail.held);
      const match = kind.endsWith('_narrower')
        ? `${held} is more specific`
        : kind.endsWith('_related')
          ? `${held} is related`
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
        label: detail.resultKind === 'project_test' ? 'Project test' : 'Assessment',
        detail: `${detail.score} out of 100 (${detail.status})`,
        weight,
      };
    case 'gap_score_missing':
      return {
        label: detail.resultKind === 'project_test' ? 'Project test' : 'Assessment',
        detail: 'Score not recorded',
        weight,
      };
    case 'gap_result_missing':
      return { label: 'Past scores', detail: 'No result recorded', weight };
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
        detail:
          detail.sharedTag === null
            ? `${outcomes[detail.outcome]} on this project`
            : `${outcomes[detail.outcome]} on a project matching ${detail.sharedTag}`,
        weight,
      };
  }
}

export function toReasons(match: MatchScore): RankReason[] {
  return [...match.contributions, ...match.gaps].map(reason);
}
