import { ASSESSMENT_KINDS } from '@aptura/db/enums';
import { z } from 'zod';

/*
 * The shapes the expert quiz procedures take and return. Expert views are
 * strict allow-lists: an answer key, rubric guidance or private note has
 * nowhere to go. A decided result's own score and pass mark are shown (C6). Build each one field by field and parse it on the way out.
 */

export const uuid = z.uuid().transform((value) => value.toLowerCase());
const instant = z.iso.datetime();
const itemId = z.string().min(1).max(64);

// --- Answers ---------------------------------------------------------------

export const choicesAnswer = z.strictObject({
  type: z.literal('choices'),
  optionIds: z.array(itemId).max(10),
});
export const textAnswer = z.strictObject({ type: z.literal('text'), text: z.string().max(60_000) });
export const taskAnswer = z.strictObject({
  type: z.literal('task'),
  task: z.strictObject({
    brief: z.string().max(10_000),
    expectedResult: z.string().max(10_000),
    checks: z
      .array(z.strictObject({ text: z.string().max(1_000), skillTag: z.string().max(100) }))
      .max(30),
  }),
});
/** What a browser may save. Video answers are only attached by the server. */
export const answerInput = z.discriminatedUnion('type', [choicesAnswer, textAnswer, taskAnswer]);
export type AnswerInput = z.infer<typeof answerInput>;
export const answerMap = z.record(itemId, answerInput);
export type AnswerMap = z.infer<typeof answerMap>;
/** Null clears an answer. Items that are left out keep their saved answer. */
export const answerChanges = z
  .record(itemId, answerInput.nullable())
  .refine((changes) => Object.keys(changes).length <= 50);
export type AnswerChanges = z.infer<typeof answerChanges>;

// --- Rules and content -----------------------------------------------------

/** What the API returns. It allows everything the database does, such as a 30-second limit. */
export const versionRules = z.strictObject({
  passScore: z.number().min(0).max(100),
  maxAttempts: z.int().min(1).nullable(),
  retakeCooldownHours: z.int().min(0).nullable(),
  timeLimitSeconds: z.int().min(1).nullable(),
  resultValidDays: z.int().min(1).nullable(),
});
export type VersionRules = z.infer<typeof versionRules>;

export const expertItem = z.discriminatedUnion('type', [
  z.strictObject({
    id: itemId,
    type: z.enum(['single', 'multiple']),
    prompt: z.string(),
    options: z.array(z.strictObject({ id: itemId, text: z.string() })),
  }),
  z.strictObject({
    id: itemId,
    type: z.enum(['text', 'task']),
    prompt: z.string(),
    maxWords: z.int(),
  }),
]);
export const expertContent = z.strictObject({
  instructions: z.string(),
  scenario: z.string().nullable(),
  items: z.array(expertItem),
  /** Titles and weights only. Empty for quizzes. */
  criteria: z.array(z.strictObject({ title: z.string(), weight: z.number() })),
});
export type ExpertContent = z.infer<typeof expertContent>;

// --- Expert: delivery ------------------------------------------------------

export const assessmentTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('application_step'), applicationStepId: uuid }),
  z.strictObject({
    kind: z.literal('project_requirement'),
    projectId: uuid,
    assessmentId: uuid,
    consent: z.strictObject({ kind: z.enum(['offer', 'invitation']), id: uuid }),
  }),
]);

export const extraTimeView = z.strictObject({
  status: z.enum(['none', 'requested', 'approved', 'declined']),
  percent: z.int().nullable(),
});

/** Mirrors `StartStatus` in `contracts/attempts.ts`, with dates as ISO strings. */
export const startStatus = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready') }),
  z.strictObject({ status: z.literal('resume'), attemptId: z.string() }),
  z.strictObject({ status: z.literal('cooldown'), retryAt: instant }),
  z.strictObject({
    status: z.literal('ops_required'),
    reason: z.enum(['no_attempts_left', 'access_ended']),
    /** The expert's own saved answers, when there are any to read. */
    attemptId: z.string().nullable(),
  }),
  z.strictObject({
    status: z.literal('blocked'),
    reason: z.enum([
      'not_found',
      'account_blocked',
      'application_closed',
      'step_locked',
      'step_done',
      'result_pending',
      'project_not_active',
      'consent_required',
      'requirement_changed',
      'assessment_not_published',
      'already_passed',
      'result_updating',
      'version_not_available',
    ]),
  }),
  z.strictObject({ status: z.literal('other_attempt_open'), attemptId: z.string() }),
]);

export const startView = z.strictObject({
  state: startStatus,
  serverNow: instant,
  /** Null when the expert may not see this assessment. */
  assessment: z
    .strictObject({
      id: z.string(),
      title: z.string(),
      kind: z.enum(ASSESSMENT_KINDS),
      instructions: z.string(),
      itemCount: z.int(),
      rules: versionRules,
      /** The limit with any approved extra time. Null means untimed. */
      timeLimitWithExtraSeconds: z.int().nullable(),
      /** Null means unlimited. */
      attemptsLeft: z.int().nullable(),
      extraTime: extraTimeView,
      /** The expert's current pass, if they have one. A null expiry means it does not expire. */
      currentPass: z.strictObject({ expiresAt: instant.nullable() }).nullable(),
    })
    .nullable(),
  /** The newest attempt for this target, if there is one. */
  latestAttemptId: z.string().nullable(),
  applicationId: z.string().nullable(),
});
export type StartView = z.infer<typeof startView>;

/** `attemptId` is set when this request started, resumed or closed an attempt. */
export const startResult = z.strictObject({ attemptId: z.string().nullable(), start: startView });
export type StartResult = z.infer<typeof startResult>;

export const attemptState = z.enum([
  'open',
  'access_ended',
  'waiting',
  'passed',
  'not_passed',
  'no_result',
  'cancelled',
]);
export const attemptEndReason = z.enum([
  'handed_in',
  'time_limit',
  'access_ended',
  'ops_ended',
  'consent_withdrawn',
]);

/** What changes while an attempt is open. Every save and submit returns it. */
export const attemptProgress = z.strictObject({
  attemptId: z.string(),
  state: attemptState,
  endReason: attemptEndReason.nullable(),
  revision: z.int().nonnegative(),
  savedAt: instant.nullable(),
  answers: answerMap,
  serverNow: instant,
  dueAt: instant.nullable(),
  cutoffAt: instant.nullable(),
});
export type AttemptProgressView = z.infer<typeof attemptProgress>;

export const attemptView = z.strictObject({
  progress: attemptProgress,
  title: z.string(),
  kind: z.enum(ASSESSMENT_KINDS),
  content: expertContent,
  versionRules,
});
export type AttemptView = z.infer<typeof attemptView>;

/** `stale`: the saved revision moved on. `closed`: it ended, and `attempt` is what counted. */
export const saveResult = z.strictObject({
  outcome: z.enum(['saved', 'stale', 'closed', 'access_ended']),
  attempt: attemptProgress,
});
export type SaveResult = z.infer<typeof saveResult>;
/** `submitted` includes replays of an earlier hand-in. */
export const submitResult = z.strictObject({
  outcome: z.enum(['submitted', 'stale', 'closed', 'access_ended']),
  attempt: attemptProgress,
});
export type SubmitResult = z.infer<typeof submitResult>;

export const resultView = z.strictObject({
  attempt: attemptProgress,
  title: z.string(),
  kind: z.enum(ASSESSMENT_KINDS),
  content: expertContent,
  passed: z.boolean().nullable(),
  /**
   * Once the result is decided: the score and the pass mark, both in percent (compliance C6).
   * Null while waiting, so a held fail shows no score before a person releases it.
   */
  marks: z
    .strictObject({ percent: z.number().min(0).max(100), passMark: z.number().min(0).max(100) })
    .nullable(),
  feedback: z.string().nullable(),
  /** Whether the application step already shows this result. */
  application: z
    .strictObject({ id: z.string(), state: z.enum(['updating', 'current']) })
    .nullable(),
  /** Who acts next. */
  next: z.enum(['expert', 'ops', 'system', 'nobody']),
  /** The start page, when another try might be possible. */
  startPath: z.string().nullable(),
  retryAt: instant.nullable(),
  /** A person checks every fail on this quiz before it is shared. Passes are shared at once. */
  heldForReview: z.boolean(),
});
export type ResultView = z.infer<typeof resultView>;

export const myAssessmentsInput = z.strictObject({ cursor: z.string().max(500).optional() });
/** Steps and attempts are paged together, at most 50 rows of each. */
export const myAssessments = z.strictObject({
  nextCursor: z.string().nullable(),
  /** Steps to look at. Start still checks access; a link here grants nothing. */
  steps: z.array(
    z.strictObject({
      applicationStepId: z.string(),
      title: z.string(),
      kind: z.enum(ASSESSMENT_KINDS),
      jobTitle: z.string(),
      stepState: z.enum(['locked', 'available', 'in_progress', 'passed', 'failed', 'waived']),
      startPath: z.string(),
    }),
  ),
  attempts: z.array(
    z.strictObject({
      attemptId: z.string(),
      title: z.string(),
      kind: z.enum(ASSESSMENT_KINDS),
      state: attemptState,
      startedAt: instant,
      endedAt: instant.nullable(),
    }),
  ),
});
export type MyAssessments = z.infer<typeof myAssessments>;
