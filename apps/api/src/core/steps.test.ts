import {
  applications,
  applicationSteps,
  assessmentAttempts,
  newId,
  readAssessmentResultCandidate,
  type ApplicationStatus,
  type ApplicationStepState,
  type Tx,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../testing/database.js';
import {
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeJob,
  makeJobStep,
  makeUser,
} from '../../../../packages/db/src/testing/fixtures.js';
import { readDecisionClock } from './pipeline/consent.js';
import {
  chooseTestStepState,
  hasCurrentTestPrerequisites,
  readNewestStepAttempt,
  readTestSteps,
  type TestStepState,
} from './steps.js';

const database = useTestDatabase();

interface Quiz {
  stepId: string;
  assessmentId: string;
  attemptId: string;
}

let expertId: string;
let applicationId: string;
let cvId: string;
let first: Quiz;
let second: Quiz;
let targetId: string;

/**
 * CV, details, two quizzes, then the target quiz. The expert has a current pass
 * for both quizzes, but their saved steps don't show it yet.
 */
beforeEach(async () => {
  const db = database.db;
  const ops = await makeUser(db, 'ops');
  const expert = await makeUser(db, 'expert');
  const job = await makeJob(db, ops.id);
  const application = await makeApplication(db, expert.id, job.id);
  expertId = expert.id;
  applicationId = application.id;
  const proofs = [];
  for (const [index, kind] of (['cv', 'details'] as const).entries()) {
    const definition = await makeJobStep(db, job.id, index + 1, kind);
    const step = await makeApplicationStep(db, application, definition.id);
    await save(step.id, { status: 'passed' });
    proofs.push(step.id);
  }
  cvId = proofs[0]!;
  const quiz = async (position: number): Promise<Quiz> => {
    const { assessment, version } = await makeAssessment(db, ops.id);
    const definition = await makeJobStep(db, job.id, position, 'assessment', assessment.id);
    const step = await makeApplicationStep(db, application, definition.id);
    const attemptId = newId();
    const at = new Date(Date.now() - 60_000);
    await db.insert(assessmentAttempts).values({
      id: attemptId,
      expertId,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
      applicationId,
      applicationStepId: step.id,
      attemptNumber: 1,
      status: 'graded',
      endReason: 'handed_in',
      startedAt: at,
      submittedAt: at,
      endedAt: at,
      gradedAt: at,
      passed: true,
      finalScore: 90,
    });
    return { stepId: step.id, assessmentId: assessment.id, attemptId };
  };
  first = await quiz(3);
  second = await quiz(4);
  const { assessment } = await makeAssessment(db, ops.id);
  const definition = await makeJobStep(db, job.id, 5, 'assessment', assessment.id);
  targetId = (await makeApplicationStep(db, application, definition.id)).id;
  await setStatus('in_assessment');
});

async function save(stepId: string, values: Partial<typeof applicationSteps.$inferInsert>) {
  await database.db.update(applicationSteps).set(values).where(eq(applicationSteps.id, stepId));
}

async function setStatus(status: ApplicationStatus) {
  await database.db
    .update(applications)
    .set({ status, submittedAt: new Date(), ...(status === 'passed' && { decidedAt: new Date() }) })
    .where(eq(applications.id, applicationId));
}

const savePass = ({ stepId, attemptId }: Quiz) =>
  save(stepId, { status: 'passed', resultAttemptId: attemptId, completedAt: new Date() });

/** The state each quiz should have now. */
async function plan(tx: Tx, clock: string, { stepId, assessmentId }: Quiz) {
  const key = { expertId, assessmentId, kind: 'assessment' as const };
  const state = chooseTestStepState(
    await readNewestStepAttempt(tx, stepId, assessmentId),
    await readAssessmentResultCandidate(tx, key),
    clock,
    true,
  );
  return [stepId, state] as const;
}

type Planned = ReadonlyMap<string, TestStepState>;

function check(planned?: (tx: Tx, clock: string) => Promise<Planned>) {
  return database.db.transaction(async (tx) => {
    const clock = await readDecisionClock(tx);
    const [target] = await readTestSteps(tx, expertId, { stepId: targetId });
    if (target === undefined) throw new Error('Missing target step');
    return planned === undefined
      ? hasCurrentTestPrerequisites(tx, target, expertId, clock)
      : hasCurrentTestPrerequisites(tx, target, expertId, clock, await planned(tx, clock));
  });
}

const planOf =
  (...quizzes: Quiz[]) =>
  async (tx: Tx, clock: string) => {
    const planned = new Map<string, TestStepState>();
    for (const quiz of quizzes) {
      const [stepId, state] = await plan(tx, clock, quiz);
      expect(state).toMatchObject({ status: 'passed', resultAttemptId: quiz.attemptId });
      planned.set(stepId, state);
    }
    return planned;
  };

const stateFor =
  (stepId: string, status: ApplicationStepState, resultAttemptId: string | null = null) =>
  async (): Promise<Planned> =>
    new Map([
      [
        stepId,
        {
          status,
          resultAttemptId,
          resultBaselineId: null,
          carriedOver: false,
          score: null,
          startedAt: null,
          submittedAt: null,
          completedAt: null,
        },
      ],
    ]);

describe('without planned steps', () => {
  const cases: { name: string; prepare: () => Promise<void>; expected: boolean }[] = [
    { name: 'neither quiz is saved as passed', prepare: async () => {}, expected: false },
    { name: 'only the first quiz is', prepare: () => savePass(first), expected: false },
    {
      name: 'both quizzes are',
      prepare: async () => {
        await savePass(first);
        await savePass(second);
      },
      expected: true,
    },
    {
      name: 'a saved pass has a different source',
      prepare: async () => {
        await savePass(first);
        await savePass({ ...second, attemptId: first.attemptId });
      },
      expected: false,
    },
    {
      name: 'one quiz is passed and the other is waived',
      prepare: async () => {
        await savePass(first);
        await save(second.stepId, { status: 'waived' });
      },
      expected: true,
    },
    {
      name: 'the CV step is not passed',
      prepare: async () => {
        await savePass(first);
        await savePass(second);
        await save(cvId, { status: 'available' });
      },
      expected: false,
    },
  ];

  it.each(cases)('uses the saved steps when $name', async ({ prepare, expected }) => {
    await prepare();
    expect(await check()).toBe(expected);
    // An empty map means nothing is planned, so it must change nothing.
    expect(await check(async () => new Map())).toBe(expected);
  });
});

describe('with planned steps', () => {
  it('uses planned steps where there are any, and saved steps for the rest', async () => {
    expect(await check(planOf(first))).toBe(false);
    expect(await check(planOf(second))).toBe(false);
    expect(await check(planOf(first, second))).toBe(true);
    await savePass(first);
    expect(await check(planOf(second))).toBe(true);
  });

  it('refuses a planned step that is no longer passed or has another source', async () => {
    await savePass(first);
    await savePass(second);
    expect(await check()).toBe(true);
    for (const status of ['locked', 'available', 'in_progress', 'failed'] as const) {
      expect(await check(stateFor(first.stepId, status))).toBe(false);
    }
    expect(await check(stateFor(first.stepId, 'passed', second.attemptId))).toBe(false);
  });

  it('never replaces a waived step', async () => {
    await save(first.stepId, { status: 'waived' });
    await savePass(second);
    expect(await check(stateFor(first.stepId, 'locked'))).toBe(true);
  });

  it('never replaces a CV or details step', async () => {
    await savePass(first);
    await savePass(second);
    expect(await check(stateFor(cvId, 'locked'))).toBe(true);
    await save(cvId, { status: 'available' });
    expect(await check(stateFor(cvId, 'passed'))).toBe(false);
  });

  it('never replaces a step after its phase has closed', async () => {
    await savePass(first);
    await savePass(second);
    await setStatus('passed');
    expect(await check(stateFor(first.stepId, 'locked'))).toBe(true);
    await save(first.stepId, { status: 'available', resultAttemptId: null, completedAt: null });
    expect(await check(planOf(first, second))).toBe(false);
  });
});
