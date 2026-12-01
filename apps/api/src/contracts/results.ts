import type { Db, Tx } from '@aptura/db';
import type {
  CurrentResult,
  ExpertPassState,
  ResultSource,
  ResultsScope,
  TestStepKind,
} from '@aptura/db';

export { currentAssessmentResultsSql, rankedAssessmentResultsSql } from '@aptura/db';
export type {
  CurrentResult,
  ExpertPassState,
  ResultSource,
  ResultsScope,
  TestStepKind,
} from '@aptura/db';

export interface AssessmentResults {
  getCurrent(
    db: Db | Tx,
    scope: ResultsScope & {
      expertIds: readonly string[];
    },
  ): Promise<readonly CurrentResult[]>;
  getPassState(
    db: Db | Tx,
    input: {
      expertId: string;
      assessmentId: string;
      stepKind: TestStepKind;
      source: ResultSource;
      asOf: Date;
    },
  ): Promise<ExpertPassState>;
}
