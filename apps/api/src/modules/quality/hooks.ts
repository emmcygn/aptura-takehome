import {
  aiAssessments,
  assignmentQualityReviews,
  assignmentWorkSamples,
  projectAssignments,
  type Tx,
} from '@aptura/db';
import { eq, inArray } from 'drizzle-orm';
import type { ModuleHooks } from '../../core/hooks.js';
import { seedQualityDemo, seedRubricDemo } from './demo.js';

/*
 * Erasure: the quality tables hold what the expert wrote (`assignment_work_samples.output_text`),
 * the AI assessor's rationale and quotes from it (`ai_assessments`), and scores and ops notes
 * about the expert (`assignment_quality_reviews`). None of it is a record we must keep, so all
 * three are deleted for every assignment of the erased expert. The assignments stay (staffing
 * owns them). Repeat erasure finds nothing and does nothing.
 */
async function eraseQualityData(tx: Tx, expertId: string): Promise<void> {
  const assignments = tx
    .select({ id: projectAssignments.id })
    .from(projectAssignments)
    .where(eq(projectAssignments.expertId, expertId));
  const samples = tx
    .select({ id: assignmentWorkSamples.id })
    .from(assignmentWorkSamples)
    .where(inArray(assignmentWorkSamples.assignmentId, assignments));
  await tx.delete(aiAssessments).where(inArray(aiAssessments.workSampleId, samples));
  await tx
    .delete(assignmentWorkSamples)
    .where(inArray(assignmentWorkSamples.assignmentId, assignments));
  await tx
    .delete(assignmentQualityReviews)
    .where(inArray(assignmentQualityReviews.assignmentId, assignments));
}

export const hooks: ModuleHooks = {
  erasure: [
    {
      name: 'quality.erase_quality_data',
      run: (tx, { expertId }) => eraseQualityData(tx, expertId),
    },
  ],
  demo: [
    {
      name: 'quality.demo_reviews',
      bind: () => ({ afterCoreSeed: ({ db }) => seedQualityDemo(db) }),
    },
    {
      name: 'quality.demo_rubrics',
      bind: () => ({ afterCoreSeed: ({ db }) => seedRubricDemo(db) }),
    },
  ],
};
