import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentResultBaselines,
  assessments,
  assessmentTimestampText,
  assessmentVersions,
  events,
  lockExpertsForPersonalData,
  newId,
} from '@aptura/db';
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { readDecisionClock } from '../../core/pipeline/consent.js';
import type { TestStepState } from '../../core/steps.js';
import { buildJobHandlers } from '../../job-handlers.js';
import { createTestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import {
  makeApplication,
  makeApplicationStep,
  makeJob,
  makeJobStep,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { lockApplications } from './advance.js';
import { voidAndQueueAttempt } from './change.js';
import { refreshApplicationTests } from './reconcile.js';
import { planTestSteps } from './test-plan.js';

const database = useTestDatabase();
const DAY = 86_400_000;
const MINUTE = 60_000;

type Run = 'refresh' | 'job';
type Sitting = 'open' | 'waiting' | 'no_result' | 'pass' | 'fail' | 'voided';

/**
 * An application with a passed CV and details step, then two quizzes. It is in
 * review, or in onboarding when the quizzes are project tests.
 */
async function setup(
  run: Run,
  submitted = true,
  kind: 'assessment' | 'project_test' = 'assessment',
) {
  const db = database.db;
  const ops = await makeUser(db, 'ops');
  const expert = await makeUser(db, 'expert');
  const job = await makeJob(db, ops.id);
  const application = await makeApplication(db, expert.id, job.id);
  const proofIds: string[] = [];
  for (const [index, proofKind] of (['cv', 'details'] as const).entries()) {
    const definition = await makeJobStep(db, job.id, index + 1, proofKind);
    const proof = await makeApplicationStep(db, application, definition.id);
    proofIds.push(proof.id);
    await db
      .update(applicationSteps)
      .set({ status: 'passed' })
      .where(eq(applicationSteps.id, proof.id));
  }
  const names = new Map<string | null, string>();

  async function addQuiz(name: string, position: number) {
    const assessmentId = newId();
    const versionId = newId();
    const lastingVersionId = newId();
    await db.insert(assessments).values({
      id: assessmentId,
      kind: 'quiz',
      title: name,
      status: 'active',
      createdBy: ops.id,
    });
    const version = {
      assessmentId,
      content: { questions: [] },
      passScore: 70,
      publishedAt: new Date(Date.now() - 10 * DAY),
      createdBy: ops.id,
    };
    await db.insert(assessmentVersions).values([
      { ...version, id: versionId, version: 1, resultValidDays: 1 },
      // A pass on this version never expires.
      { ...version, id: lastingVersionId, version: 2, resultValidDays: null },
    ]);
    const definition = await makeJobStep(db, job.id, position, kind, assessmentId);
    const step = await makeApplicationStep(db, application, definition.id);
    names.set(step.id, name);

    const addAttempt = async (
      number: number,
      result: Sitting,
      at: Date | SQL = new Date(Date.now() - 10 * MINUTE + number * MINUTE),
      source = { applicationId: application.id, applicationStepId: step.id },
      assessmentVersionId = versionId,
    ) => {
      const id = newId();
      names.set(id, `${name} attempt ${number}`);
      const ended = { submittedAt: at, endedAt: at, endReason: 'handed_in' as const };
      const graded = (passed: boolean) => ({
        ...ended,
        status: 'graded' as const,
        gradedAt: at,
        passed,
        finalScore: passed ? 90 : 30,
      });
      const states = {
        open: { status: 'in_progress', awaiting: 'expert' },
        waiting: { ...ended, status: 'submitted', awaiting: 'system' },
        no_result: { status: 'expired', endedAt: at, endReason: 'access_ended' },
        pass: graded(true),
        fail: graded(false),
        voided: { ...graded(true), status: 'voided' },
      } as const;
      await db.insert(assessmentAttempts).values({
        id,
        expertId: expert.id,
        assessmentId,
        assessmentVersionId,
        ...source,
        attemptNumber: number,
        startedAt: at,
        ...states[result],
      });
      return id;
    };
    /** This step's own pass, which never expires. */
    const addLastingPass = (number: number, at: Date | SQL) =>
      addAttempt(number, 'pass', at, undefined, lastingVersionId);
    /** A result for this quiz from another application. */
    const addElsewhere = async (
      number: number,
      result: 'pass' | 'fail',
      at: Date | SQL = new Date(),
    ) => {
      const otherJob = await makeJob(db, ops.id);
      const other = await makeApplication(db, expert.id, otherJob.id);
      const otherDefinition = await makeJobStep(db, otherJob.id, 1, kind, assessmentId);
      const otherStep = await makeApplicationStep(db, other, otherDefinition.id);
      return addAttempt(number, result, at, {
        applicationId: other.id,
        applicationStepId: otherStep.id,
      });
    };
    const addBaseline = async (decidedAt: Date, expires = true) => {
      const id = newId();
      names.set(id, `${name} baseline`);
      await db.insert(assessmentResultBaselines).values({
        id,
        expertId: expert.id,
        kind,
        assessmentId,
        status: 'passed',
        score: 92,
        decidedAt,
        updatedAt: decidedAt,
        expiresAt: expires ? new Date(decidedAt.getTime() + DAY) : null,
      });
      return id;
    };
    const addExpiredBaseline = () => addBaseline(new Date(Date.now() - 2 * DAY));
    const save = (values: Partial<typeof applicationSteps.$inferInsert>) =>
      db.update(applicationSteps).set(values).where(eq(applicationSteps.id, step.id));
    return {
      step,
      addAttempt,
      addLastingPass,
      addElsewhere,
      addBaseline,
      addExpiredBaseline,
      save,
    };
  }

  const first = await addQuiz('first', 3);
  const second = await addQuiz('second', 4);
  const stepIds = [first.step.id, second.step.id];
  if (submitted) {
    await db
      .update(applications)
      .set({
        status: kind === 'assessment' ? 'in_assessment' : 'onboarding',
        submittedAt: new Date(),
      })
      .where(eq(applications.id, application.id));
  }

  const handler = buildJobHandlers(createTestApp(db).deps)['pipeline.reconcile_attempt'];
  if (handler === undefined) throw new Error('Missing reconcile job');

  /** `attemptIds` are the attempts whose jobs run. The refresh does not use them. */
  async function update(...attemptIds: string[]) {
    if (run === 'job') {
      if (attemptIds.length === 0) throw new Error('The job needs an attempt');
      for (const attemptId of attemptIds) {
        await handler!({ attemptId }, { jobId: newId(), messageId: newId(), attempt: 1 });
      }
      return;
    }
    await db.transaction(async (tx) => {
      await lockExpertsForPersonalData(tx, [expert.id]);
      await lockApplications(tx, expert.id, [application.id]);
      const clock = await readDecisionClock(tx);
      await refreshApplicationTests(tx, expert.id, application.id, clock);
    });
  }

  /** Every step event in order, with IDs replaced by names. */
  async function history() {
    const rows = await db
      .select({ type: events.type, subjectId: events.subjectId, payload: events.payload })
      .from(events)
      .where(and(eq(events.expertId, expert.id), inArray(events.subjectId, stepIds)))
      .orderBy(asc(events.occurredAt), asc(events.id));
    return rows.map(({ type, subjectId, payload }) => {
      const saved = payload as Record<string, unknown>;
      const attemptId = saved['attemptId'];
      const summary: Record<string, unknown> = {
        type,
        step: names.get(subjectId),
        attempt: typeof attemptId === 'string' ? names.get(attemptId) : attemptId,
      };
      for (const field of ['cause', 'passed', 'score', 'carriedOver', 'awaiting', 'endReason']) {
        if (field in saved) summary[field] = saved[field];
      }
      return summary;
    });
  }

  async function steps() {
    const rows = await db
      .select({
        id: applicationSteps.id,
        status: applicationSteps.status,
        score: applicationSteps.score,
        carriedOver: applicationSteps.carriedOver,
        attempt: applicationSteps.resultAttemptId,
        baseline: applicationSteps.resultBaselineId,
        started: sql<boolean>`${applicationSteps.startedAt} IS NOT NULL`,
        submitted: sql<boolean>`${applicationSteps.submittedAt} IS NOT NULL`,
        completed: sql<boolean>`${applicationSteps.completedAt} IS NOT NULL`,
      })
      .from(applicationSteps)
      .where(inArray(applicationSteps.id, stepIds));
    return Object.fromEntries(
      rows.map(({ id, attempt, baseline, ...row }) => [
        names.get(id),
        {
          ...row,
          attempt: attempt === null ? null : names.get(attempt),
          baseline: baseline === null ? null : names.get(baseline),
        },
      ]),
    );
  }

  /** All eight fields of each quiz step, with exact times. */
  async function exactSteps() {
    const time = (column: SQL | typeof applicationSteps.startedAt) =>
      assessmentTimestampText<string | null>(sql`${column}`);
    const rows = await db
      .select({
        id: applicationSteps.id,
        status: applicationSteps.status,
        score: applicationSteps.score,
        carriedOver: applicationSteps.carriedOver,
        resultAttemptId: applicationSteps.resultAttemptId,
        resultBaselineId: applicationSteps.resultBaselineId,
        startedAt: time(applicationSteps.startedAt),
        submittedAt: time(applicationSteps.submittedAt),
        completedAt: time(applicationSteps.completedAt),
      })
      .from(applicationSteps)
      .where(inArray(applicationSteps.id, stepIds));
    return new Map<string, TestStepState>(rows.map(({ id, ...state }) => [id, state]));
  }

  /**
   * Plans in a read-only transaction, then refreshes at the same time. Every
   * planned step must be saved exactly as planned, and no other step may change.
   */
  async function expectPlanMatchesRefresh() {
    const before = await exactSteps();
    const { clock, plan } = await db.transaction(
      async (tx) => {
        const clock = await readDecisionClock(tx);
        const input = { expertId: expert.id, applicationId: application.id, clock };
        return { clock, plan: await planTestSteps(tx, input) };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    expect(await exactSteps()).toEqual(before);
    await db.transaction(async (tx) => {
      await lockExpertsForPersonalData(tx, [expert.id]);
      await lockApplications(tx, expert.id, [application.id]);
      await refreshApplicationTests(tx, expert.id, application.id, clock);
    });
    const planned = new Map(plan.map(({ target, state }) => [target.step.id, state]));
    expect(await exactSteps()).toEqual(new Map([...before, ...planned]));
    return Object.fromEntries(
      [...planned].map(([id, { status }]) => [names.get(id) ?? id, status]),
    );
  }

  return {
    db,
    application,
    proofIds,
    first,
    second,
    update,
    history,
    steps,
    expectPlanMatchesRefresh,
  };
}

const locked = {
  status: 'locked',
  score: null,
  carriedOver: false,
  attempt: null,
  baseline: null,
  started: false,
  submitted: false,
  completed: false,
};
const available = { ...locked, status: 'available' };
const decided = (attempt: string, passed = true, score = passed ? 90 : 30) => ({
  ...locked,
  status: passed ? 'passed' : 'failed',
  score,
  attempt,
  started: true,
  submitted: true,
  completed: true,
});
const completed = (
  step: string,
  attempt: string,
  cause: string,
  passed = true,
  score = passed ? 90 : 30,
) => ({
  type: 'step.completed',
  step,
  attempt,
  cause,
  passed,
  score,
  carriedOver: false,
  endReason: 'handed_in',
});
const reopened = (step: string, attempt: string | null, cause: string) => ({
  type: 'step.reopened',
  step,
  attempt,
  cause,
});

// These expected events and steps were recorded before the refresh and the job
// started to use the shared plan. Neither may change them.
for (const run of ['refresh', 'job'] as const) {
  it(`records a failed decision (${run})`, async () => {
    const { first, update, history, steps } = await setup(run);
    await update(await first.addAttempt(1, 'fail'));
    expect(await history()).toEqual([completed('first', 'first attempt 1', 'decision', false)]);
    expect(await steps()).toEqual({ first: decided('first attempt 1', false), second: locked });
  });

  it(`records a hand-in that is waiting for a result (${run})`, async () => {
    const { first, update, history, steps } = await setup(run);
    const attemptId = await first.addAttempt(1, 'waiting');
    await update(attemptId);
    await update(attemptId);
    expect(await history()).toEqual([
      {
        type: 'step.submitted',
        step: 'first',
        attempt: 'first attempt 1',
        awaiting: 'system',
        endReason: 'handed_in',
      },
    ]);
    expect(await steps()).toEqual({
      first: { ...locked, status: 'in_progress', started: true, submitted: true },
      second: locked,
    });
  });

  it(`records a corrected score from the same attempt (${run})`, async () => {
    const { db, first, update, history, steps } = await setup(run);
    const attemptId = await first.addAttempt(1, 'pass');
    await update(attemptId);
    await db
      .update(assessmentAttempts)
      .set({ finalScore: 80 })
      .where(eq(assessmentAttempts.id, attemptId));
    await update(attemptId);
    expect(await history()).toEqual([
      completed('first', 'first attempt 1', 'decision'),
      completed('first', 'first attempt 1', 'correction', true, 80),
    ]);
    expect(await steps()).toEqual({
      first: decided('first attempt 1', true, 80),
      second: available,
    });
  });

  it(`falls back to the earlier attempt when the newest is voided (${run})`, async () => {
    const { db, first, update, history, steps } = await setup(run);
    await first.addAttempt(1, 'pass');
    const newest = await first.addAttempt(2, 'fail');
    await update(newest);
    await db.transaction((tx) => voidAndQueueAttempt(tx, newest));
    await update(newest);
    expect(await history()).toEqual([
      completed('first', 'first attempt 2', 'decision', false),
      completed('first', 'first attempt 1', 'fallback'),
    ]);
    expect(await steps()).toEqual({ first: decided('first attempt 1'), second: available });
  });

  it(`reopens the step when its only attempt is voided (${run})`, async () => {
    const { db, first, update, history, steps } = await setup(run);
    const attemptId = await first.addAttempt(1, 'pass');
    await update(attemptId);
    await db.transaction((tx) => voidAndQueueAttempt(tx, attemptId));
    await update(attemptId);
    expect(await history()).toEqual([
      completed('first', 'first attempt 1', 'decision'),
      reopened('first', 'first attempt 1', 'attempt_voided'),
    ]);
    expect(await steps()).toEqual({ first: available, second: locked });
  });

  it(`reopens an expired pass and locks the quiz after it (${run})`, async () => {
    const { first, second, update, history, steps } = await setup(run);
    const old = new Date(Date.now() - 2 * DAY);
    const expired = await first.addAttempt(1, 'pass', old);
    const later = await second.addAttempt(1, 'pass');
    const saved = { status: 'passed' as const, score: 90, completedAt: old };
    await first.save({ ...saved, resultAttemptId: expired });
    await second.save({ ...saved, resultAttemptId: later });
    await update(expired);
    expect(await history()).toEqual([reopened('first', 'first attempt 1', 'attempt_expired')]);
    expect(await steps()).toEqual({ first: available, second: locked });
  });

  it(`does not repeat a completion when an earlier quiz is passed again (${run})`, async () => {
    const { db, first, second, update, history, steps } = await setup(run);
    const before = await first.addAttempt(1, 'pass');
    const later = await second.addAttempt(1, 'pass');
    await update(before, later);
    await db.transaction((tx) => voidAndQueueAttempt(tx, before));
    await update(before);
    expect(await steps()).toEqual({ first: available, second: locked });
    const replacement = await first.addAttempt(2, 'pass');
    await update(replacement);
    expect(await history()).toEqual([
      completed('first', 'first attempt 1', 'decision'),
      completed('second', 'second attempt 1', 'decision'),
      reopened('first', 'first attempt 1', 'attempt_voided'),
      completed('first', 'first attempt 2', 'decision'),
    ]);
    expect(await steps()).toEqual({
      first: decided('first attempt 2'),
      second: decided('second attempt 1'),
    });
  });
}

// No attempt names a baseline, so the job cannot run for one.
it('reopens an expired carried baseline in a refresh', async () => {
  const { first, update, history, steps } = await setup('refresh');
  const baselineId = await first.addExpiredBaseline();
  await first.save({
    status: 'passed',
    score: 92,
    carriedOver: true,
    resultBaselineId: baselineId,
    completedAt: new Date(Date.now() - 2 * DAY),
  });
  await update();
  await update();
  expect(await history()).toEqual([reopened('first', null, 'carried_result_ended')]);
  expect(await steps()).toEqual({ first: available, second: locked });
});

/** A time with microseconds, which a `Date` would lose. It is the same in one statement. */
const exactly = (ago: string) =>
  sql`date_trunc('second', now()) - ${ago}::interval + interval '123456 microseconds'`;

describe('planTestSteps', () => {
  const sittings = ['none', 'open', 'waiting', 'no_result', 'pass', 'fail', 'voided', 'expired'];
  const others = ['none', 'newer pass', 'older pass', 'newer fail', 'baseline', 'expired baseline'];
  const combinations = sittings.flatMap((sitting) =>
    others.map((other) => [sitting, other] as const),
  );

  it.each(combinations)(
    'plans exactly what a refresh saves (sitting: %s, other result: %s)',
    async (sitting, other) => {
      const { first, second, expectPlanMatchesRefresh } = await setup('refresh');
      // Attempts for one quiz are numbered in order, so an older pass goes first.
      if (other === 'older pass') await first.addElsewhere(1, 'pass', exactly('20 minutes'));
      if (sitting === 'expired') await first.addAttempt(2, 'pass', exactly('2 days'));
      else if (sitting !== 'none')
        await first.addAttempt(2, sitting as Sitting, exactly('10 minutes'));
      if (other === 'newer pass') await first.addElsewhere(3, 'pass', exactly('1 minute'));
      if (other === 'newer fail') await first.addElsewhere(3, 'fail', exactly('1 minute'));
      if (other === 'baseline') await first.addBaseline(new Date(Date.now() - 5 * MINUTE), false);
      if (other === 'expired baseline') await first.addExpiredBaseline();
      // The second quiz has its own pass, so it depends only on the first.
      await second.addAttempt(1, 'pass', exactly('3 minutes'));

      const planned = await expectPlanMatchesRefresh();
      expect(planned['second']).toBe(planned['first'] === 'passed' ? 'passed' : 'locked');
      // Planning from the newly saved steps must give the same result.
      expect(await expectPlanMatchesRefresh()).toEqual(planned);
    },
  );

  it('locks a later saved pass when the quiz before it has expired', async () => {
    const { first, second, expectPlanMatchesRefresh } = await setup('refresh');
    const old = new Date(Date.now() - 2 * DAY);
    const saved = { status: 'passed' as const, score: 90, completedAt: old };
    await first.save({ ...saved, resultAttemptId: await first.addAttempt(1, 'pass', old) });
    await second.save({ ...saved, resultAttemptId: await second.addAttempt(1, 'pass') });
    expect(await expectPlanMatchesRefresh()).toEqual({ first: 'available', second: 'locked' });
  });

  it('opens a later pass when the saved source of the quiz before it is out of date', async () => {
    const { first, second, expectPlanMatchesRefresh } = await setup('refresh');
    const older = await first.addAttempt(1, 'pass');
    await first.addAttempt(2, 'pass');
    await first.save({
      status: 'passed',
      score: 90,
      completedAt: new Date(),
      resultAttemptId: older,
    });
    await second.addAttempt(1, 'pass');
    expect(await expectPlanMatchesRefresh()).toEqual({ first: 'passed', second: 'passed' });
  });

  it('leaves a waived quiz out of the plan and opens the next one', async () => {
    const { first, expectPlanMatchesRefresh } = await setup('refresh');
    await first.addAttempt(1, 'fail');
    await first.save({ status: 'waived' });
    expect(await expectPlanMatchesRefresh()).toEqual({ second: 'available' });
  });

  describe.each(['assessment', 'project_test'] as const)('a lasting pass on a %s', (kind) => {
    it.each(['attempt', 'baseline'] as const)(
      'is replaced by a newer %s that has expired, with one exact event',
      async (source) => {
        const { first, second, history, expectPlanMatchesRefresh } = await setup(
          'refresh',
          true,
          kind,
        );
        await first.addLastingPass(1, exactly('3 days'));
        await second.addLastingPass(1, exactly('3 days'));
        const other =
          source === 'attempt'
            ? { resultAttemptId: await first.addElsewhere(2, 'pass', exactly('2 days')) }
            : { resultBaselineId: await first.addExpiredBaseline() };
        // What was saved while the newer pass was current.
        await first.save({
          ...other,
          status: 'passed',
          score: source === 'attempt' ? 90 : 92,
          carriedOver: true,
          completedAt: new Date(Date.now() - 2 * DAY),
        });
        expect(await expectPlanMatchesRefresh()).toEqual({ first: 'available', second: 'locked' });
        expect(await expectPlanMatchesRefresh()).toEqual({ first: 'available', second: 'locked' });
        expect(await history()).toEqual([
          reopened(
            'first',
            source === 'attempt' ? 'first attempt 2' : 'first attempt 1',
            'carried_result_ended',
          ),
        ]);
      },
    );

    it('is replaced by an expired pass decided at the same microsecond', async () => {
      const { first, second, expectPlanMatchesRefresh } = await setup('refresh', true, kind);
      // Both use one saved time, so they are exactly equal.
      const [row] = await database.db.execute<{ at: string }>(
        sql`SELECT (${exactly('2 days')})::text AS at`,
      );
      const at = sql`${row?.at ?? ''}::timestamptz`;
      await first.addLastingPass(1, at);
      // With equal times, the attempt with the higher number is the newest.
      await first.addElsewhere(2, 'pass', at);
      await second.addLastingPass(1, exactly('3 days'));
      expect(await expectPlanMatchesRefresh()).toEqual({ first: 'available', second: 'locked' });
    });

    it('stays when the newer result from another application is a fail', async () => {
      const { first, second, expectPlanMatchesRefresh } = await setup('refresh', true, kind);
      await first.addLastingPass(1, exactly('3 days'));
      await first.addElsewhere(2, 'fail', exactly('2 days'));
      await second.addLastingPass(1, exactly('3 days'));
      expect(await expectPlanMatchesRefresh()).toEqual({ first: 'passed', second: 'passed' });
    });
  });

  it('keeps its own pass when a baseline is tied, because an attempt is newer', async () => {
    const { first, second, expectPlanMatchesRefresh } = await setup('refresh');
    const at = new Date(Date.now() - 2 * DAY);
    await first.addLastingPass(1, at);
    await first.addBaseline(at);
    await second.addLastingPass(1, exactly('3 days'));
    expect(await expectPlanMatchesRefresh()).toEqual({ first: 'passed', second: 'passed' });
  });

  it('uses the saved CV and details steps without checking them again', async () => {
    const { db, proofIds, first, second, expectPlanMatchesRefresh } = await setup('refresh');
    await first.addAttempt(1, 'pass');
    await second.addAttempt(1, 'pass');
    for (const proofId of proofIds) {
      const save = (status: 'passed' | 'available') =>
        db.update(applicationSteps).set({ status }).where(eq(applicationSteps.id, proofId));
      await save('available');
      expect(await expectPlanMatchesRefresh()).toEqual({ first: 'locked', second: 'locked' });
      await save('passed');
      expect(await expectPlanMatchesRefresh()).toEqual({ first: 'passed', second: 'passed' });
    }
  });

  it.each(['draft', 'passed', 'offered', 'ready', 'declined'] as const)(
    'plans nothing while the application is %s',
    async (status) => {
      const { db, application, first, expectPlanMatchesRefresh } = await setup(
        'refresh',
        status !== 'draft',
      );
      await first.addAttempt(1, 'pass');
      if (status !== 'draft') {
        await db
          .update(applications)
          .set({ status, decidedAt: new Date() })
          .where(eq(applications.id, application.id));
      }
      expect(await expectPlanMatchesRefresh()).toEqual({});
    },
  );
});
