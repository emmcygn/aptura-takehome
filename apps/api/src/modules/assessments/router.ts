import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';
import { expertProcedure, opsProcedure, router } from '../../trpc.js';
import { jobQuizDraftInput } from './job-quiz-content.js';
import {
  createJobQuizDraft,
  createJobQuizVersion,
  getJobQuiz,
  publishJobQuiz,
  updateJobQuizDraft,
} from './job-quizzes.js';
import type { getPracticePage, updatePractice } from './practice.js';
import { practiceAnswers } from './practice-quiz.js';
import { listHeldResults, releaseHeldResult } from './held-results.js';
import { archiveAssessment, listLibrary, reuseAssessment } from './library.js';
import { deliveryRouter } from './router-delivery.js';

const id = z.uuid().transform((value) => value.toLowerCase());
const target = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('application_step'), applicationStepId: id }),
  z.strictObject({
    kind: z.literal('project_requirement'),
    projectId: id,
    assessmentId: id,
    consent: z.strictObject({ kind: z.enum(['offer', 'invitation']), id }),
  }),
]);
const command = { attemptId: id, revision: z.int().nonnegative() };

/*
 * The practice quiz is off in every environment. Its old page still
 * type-checks against these four routes, so they keep their input and output
 * types. They refuse before any input, service or database call.
 */
function refusePractice(): void {
  throw new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'The practice quiz is unavailable.',
  });
}
const practice = expertProcedure.use(({ next }) => {
  refusePractice();
  return next();
});
function unreachable<Output>(): Promise<Output> {
  return Promise.reject(new Error('The practice quiz is off'));
}
type PracticePage = Awaited<ReturnType<typeof getPracticePage>>;
type PracticeUpdate = Awaited<ReturnType<typeof updatePractice>>;

export const assessmentsRouter = router({
  delivery: deliveryRouter,
  /** The ops library of every assessment: never returns questions or answers. */
  library: router({
    list: opsProcedure.query(({ ctx }) => listLibrary(ctx.db)),
    reuse: opsProcedure
      .input(z.strictObject({ assessmentId: id, jobId: id }))
      .mutation(({ ctx, input }) =>
        reuseAssessment(ctx, ctx.user.id, input.assessmentId, input.jobId),
      ),
    archive: opsProcedure
      .input(z.strictObject({ assessmentId: id }))
      .mutation(({ ctx, input }) => archiveAssessment(ctx, ctx.user.id, input.assessmentId)),
  }),
  /** Ops: results held for review (hold_results_for_review) and their release. */
  heldResults: router({
    list: opsProcedure.query(({ ctx }) => listHeldResults(ctx.db)),
    release: opsProcedure
      .input(
        z.strictObject({
          attemptId: id,
          requestId: id,
          passed: z.boolean(),
          note: z.string().trim().max(1000).optional(),
        }),
      )
      .mutation(({ ctx, input }) => releaseHeldResult(ctx, ctx.user.id, input)),
  }),
  jobQuiz: router({
    get: opsProcedure
      .input(z.strictObject({ jobId: id }))
      .query(({ ctx, input }) => getJobQuiz(ctx.db, input.jobId)),
    createDraft: opsProcedure
      .input(z.strictObject({ jobId: id, quiz: jobQuizDraftInput }))
      .mutation(({ ctx, input }) => createJobQuizDraft(ctx, ctx.user.id, input.jobId, input.quiz)),
    updateDraft: opsProcedure
      .input(z.strictObject({ jobId: id, versionId: id, quiz: jobQuizDraftInput }))
      .mutation(({ ctx, input }) =>
        updateJobQuizDraft(ctx, ctx.user.id, input.jobId, input.versionId, input.quiz),
      ),
    createVersion: opsProcedure
      .input(z.strictObject({ jobId: id, fromVersionId: id }))
      .mutation(({ ctx, input }) =>
        createJobQuizVersion(ctx, ctx.user.id, input.jobId, input.fromVersionId),
      ),
    publish: opsProcedure
      .input(z.strictObject({ jobId: id, versionId: id }))
      .mutation(({ ctx, input }) => publishJobQuiz(ctx, ctx.user.id, input.jobId, input.versionId)),
  }),
  startPage: practice.input(target).query(() => unreachable<PracticePage>()),
  start: practice.input(target).mutation(() => unreachable<PracticePage>()),
  saveAnswers: practice
    .input(z.strictObject({ ...command, answers: practiceAnswers }))
    .mutation(() => unreachable<PracticeUpdate>()),
  submit: practice.input(z.strictObject(command)).mutation(() => unreachable<PracticeUpdate>()),
});
