import { index, pgTable, unique, uuid } from 'drizzle-orm/pg-core';
import { createdAt, id } from './columns.js';
import { assessments } from './assessments.js';
import { jobs } from './jobs.js';

/** The custom quiz owned by a job. Versions remain on the stable assessment. */
export const jobQuizzes = pgTable(
  'job_quizzes',
  {
    id: id(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    assessmentId: uuid('assessment_id')
      .notNull()
      .references(() => assessments.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('job_quizzes_job_unique').on(t.jobId),
    unique('job_quizzes_assessment_unique').on(t.assessmentId),
    index('job_quizzes_job_id_idx').on(t.jobId),
    index('job_quizzes_assessment_id_idx').on(t.assessmentId),
  ],
);

export type JobQuiz = typeof jobQuizzes.$inferSelect;
export type NewJobQuiz = typeof jobQuizzes.$inferInsert;
