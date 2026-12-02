import {
  applicationSteps,
  applications,
  assessments,
  events,
  jobSteps,
  jobs,
  newId,
  projects,
  users,
  type Db,
} from '@aptura/db';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createTestApp, insertAccount } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { insertApplication, insertProject, insertQuiz, jobInput } from '../../testing/jobs.js';
import { lockRace } from '../../testing/lock-race.js';
import { closeJob, createJob, publishJob, updateJob } from './service.js';

const database = useTestDatabase();
const context = (db: Db) => ({
  db,
  env: createTestApp(database.db).deps.env,
  deadline: undefined,
});

/** Turns a rejected promise into a value so a test can read its reason. */
const outcome = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({
      reason: (error as { reason?: string }).reason ?? 'unknown',
    }),
  );

async function setup() {
  const ops = await insertAccount(database.db, 'ops');
  const projectId = await insertProject(database.db, ops.id);
  const { jobId } = await createJob(context(database.db), ops.id, jobInput(projectId));
  return { ops, projectId, jobId };
}

const userShare = /from "users" .* for share/i;
const projectShare = /from "projects" .* for share/i;
const jobUpdate = /from "jobs" .* for update/i;

/** Takes the row's strongest lock from another connection. Fails at once if anyone holds any lock on it. */
const expectUnlocked = (table: typeof jobs | typeof projects, id: string) =>
  database.db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: table.id })
      .from(table)
      .where(eq(table.id, id))
      .for('update', { noWait: true });
    expect(rows).toEqual([{ id }]);
  });

describe('suspending the ops user during a write', () => {
  const suspend = (db: Db, userId: string) =>
    db.transaction(async (tx) => {
      await tx.update(users).set({ status: 'suspended' }).where(eq(users.id, userId));
    });
  const actions = ['create', 'update', 'publish', 'close'] as const;

  async function prepare(action: (typeof actions)[number]) {
    const saved = await setup();
    const { ops, projectId, jobId } = saved;
    if (action === 'close') {
      await publishJob(context(database.db), ops.id, { jobId, revision: 1 });
    }
    const write = (db: Db): Promise<{ value: unknown } | { reason: string }> => {
      switch (action) {
        case 'create':
          return outcome(createJob(context(db), ops.id, jobInput(projectId)));
        case 'update':
          return outcome(
            updateJob(context(db), ops.id, {
              jobId,
              revision: 1,
              input: jobInput(projectId, { title: 'Changed' }),
            }),
          );
        case 'publish':
          return outcome(publishJob(context(db), ops.id, { jobId, revision: 1 }));
        case 'close':
          return outcome(closeJob(context(db), ops.id, jobId));
      }
    };
    const rows = async () => ({
      jobs: await database.db
        .select()
        .from(jobs)
        .where(eq(jobs.projectId, projectId))
        .orderBy(asc(jobs.id)),
      events: await database.db
        .select()
        .from(events)
        .where(eq(events.actorUserId, ops.id))
        .orderBy(asc(events.id)),
    });
    return { ...saved, write, rows };
  }

  it.each(actions)(
    'first: %s waits on the user before locking anything else, then is refused',
    async (action) => {
      const { ops, projectId, jobId, write, rows } = await prepare(action);
      const before = await rows();
      const [, result] = await lockRace(database, {
        first: (db) => suspend(db, ops.id),
        inspectWhileBlocked: async () => {
          await expectUnlocked(projects, projectId);
          await expectUnlocked(jobs, jobId);
        },
        second: write,
        waitsOn: userShare,
      });
      expect(result).toEqual({ reason: 'ops_inactive' });
      expect(await rows()).toEqual(before);
    },
  );

  it.each(actions)('second: it waits until %s has saved', async (action) => {
    const { ops, write, rows } = await prepare(action);
    const before = await rows();
    const [result] = await lockRace(database, {
      first: write,
      pauseAfter: userShare,
      second: (db) => suspend(db, ops.id),
      waitsOn: /update "users"/i,
    });
    expect(result).toHaveProperty('value');
    expect((await rows()).events).toHaveLength(before.events.length + 1);
    const [user] = await database.db.select().from(users).where(eq(users.id, ops.id));
    expect(user?.status).toBe('suspended');
  });
});

describe('publishing against a change to the project status', () => {
  it('a project pause that commits first stops the publish, which waits on the project lock', async () => {
    const { ops, projectId, jobId } = await setup();
    const [pause, publish] = await lockRace(database, {
      first: (db) =>
        db.transaction(async (tx) => {
          await tx.update(projects).set({ status: 'paused' }).where(eq(projects.id, projectId));
        }),
      inspectWhileBlocked: () => expectUnlocked(jobs, jobId),
      second: (db) => outcome(publishJob(context(db), ops.id, { jobId, revision: 1 })),
      waitsOn: projectShare,
    });
    expect(pause).toBeUndefined();
    expect(publish).toEqual({ reason: 'job_not_publishable' });
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job?.status).toBe('draft');
  });

  it('a publish that holds the project lock first publishes, and the pause waits for it', async () => {
    const { ops, projectId, jobId } = await setup();
    const [publish] = await lockRace(database, {
      first: (db) => outcome(publishJob(context(db), ops.id, { jobId, revision: 1 })),
      pauseAfter: projectShare,
      second: (db) =>
        db.transaction(async (tx) => {
          await tx.update(projects).set({ status: 'paused' }).where(eq(projects.id, projectId));
        }),
      waitsOn: /update "projects"/i,
    });
    expect(publish).toMatchObject({ value: { status: 'published', changed: true } });
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    const [project] = await database.db.select().from(projects).where(eq(projects.id, projectId));
    expect(job?.status).toBe('published');
    expect(project?.status).toBe('paused');
  });
});

describe('publishing against a change to a test', () => {
  it('uses the kind saved while it waited on the test lock', async () => {
    const { ops, projectId } = await setup();
    const quiz = await insertQuiz(database.db, ops.id);
    const { jobId } = await createJob(
      context(database.db),
      ops.id,
      jobInput(projectId, { assessmentIds: [quiz] }),
    );
    const [, publish] = await lockRace(database, {
      first: (db) =>
        db.transaction(async (tx) => {
          await tx.update(assessments).set({ kind: 'written' }).where(eq(assessments.id, quiz));
        }),
      second: (db) => outcome(publishJob(context(db), ops.id, { jobId, revision: 1 })),
      waitsOn: /from "assessments" .* for share/i,
    });
    expect(publish).toEqual({ reason: 'job_not_publishable' });
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job?.status).toBe('draft');
  });
});

describe('a job that moves projects before it is locked', () => {
  it('starts again, and publishing checks the new project', async () => {
    const ops = await insertAccount(database.db, 'ops');
    const oldProject = await insertProject(database.db, ops.id, 'paused');
    const newProject = await insertProject(database.db, ops.id);
    const { jobId } = await createJob(context(database.db), ops.id, jobInput(oldProject));
    const [, publish] = await lockRace(database, {
      first: (db) =>
        db.transaction(async (tx) => {
          await tx.select().from(projects).where(eq(projects.id, oldProject)).for('update');
        }),
      // Publishing has read the old project ID, and is waiting to lock that project.
      inspectWhileBlocked: async () => {
        await database.db.update(jobs).set({ projectId: newProject }).where(eq(jobs.id, jobId));
      },
      second: (db) => outcome(publishJob(context(db), ops.id, { jobId, revision: 1 })),
      waitsOn: projectShare,
    });
    // Without the restart, the new project would be neither locked nor found.
    expect(publish).toMatchObject({ value: { status: 'published', changed: true } });
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job).toMatchObject({ status: 'published', projectId: newProject });
  });
});

describe('two edits with the same revision', () => {
  it('let only the one that gets the job lock first win', async () => {
    const { ops, projectId, jobId } = await setup();
    const edit = (db: Db, title: string) =>
      outcome(
        updateJob(context(db), ops.id, {
          jobId,
          revision: 1,
          input: jobInput(projectId, { title }),
        }),
      );
    const [one, two] = await lockRace(database, {
      first: (db) => edit(db, 'Winner'),
      pauseAfter: jobUpdate,
      second: (db) => edit(db, 'Loser'),
      waitsOn: jobUpdate,
    });
    expect(one).toMatchObject({ value: { revision: 2, changed: true } });
    expect(two).toEqual({ reason: 'stale_state' });
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job?.title).toBe('Winner');
  });
});

describe('a structure edit against an application starting', () => {
  const start = (db: Db, jobId: string) =>
    db.transaction(async (tx) => {
      // What the apply flow does: hold the job, then read its steps and insert.
      await tx.select().from(jobs).where(eq(jobs.id, jobId)).for('share');
      await insertApplication(tx, jobId);
    });

  it('an application that commits first freezes the structure', async () => {
    const { ops, projectId, jobId } = await setup();
    const quiz = await insertQuiz(database.db, ops.id);
    const [, edit] = await lockRace(database, {
      first: (db) => start(db, jobId),
      second: (db) =>
        outcome(
          updateJob(context(db), ops.id, {
            jobId,
            revision: 1,
            input: jobInput(projectId, { assessmentIds: [quiz] }),
          }),
        ),
      waitsOn: jobUpdate,
    });
    expect(edit).toEqual({ reason: 'job_steps_locked' });
    const steps = await database.db.select().from(jobSteps).where(eq(jobSteps.jobId, jobId));
    expect(steps.map((step) => step.kind)).not.toContain('assessment');
  });

  it('an edit that holds the job first supplies the steps the application then gets', async () => {
    const { ops, projectId, jobId } = await setup();
    const quiz = await insertQuiz(database.db, ops.id);
    const [edit] = await lockRace(database, {
      first: (db) =>
        outcome(
          updateJob(context(db), ops.id, {
            jobId,
            revision: 1,
            input: jobInput(projectId, { assessmentIds: [quiz] }),
          }),
        ),
      pauseAfter: jobUpdate,
      second: (db) => start(db, jobId),
      waitsOn: /from "jobs" .* for share/i,
    });
    expect(edit).toMatchObject({ value: { revision: 2, changed: true } });
    const steps = await database.db.select().from(jobSteps).where(eq(jobSteps.jobId, jobId));
    expect(steps.map((step) => step.kind)).toContain('assessment');
    const copied = await database.db
      .select()
      .from(applicationSteps)
      .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
      .where(eq(applications.jobId, jobId));
    expect(copied).toHaveLength(steps.length);
  });
});

describe('moving a job between two projects', () => {
  // Moves in opposite directions cannot deadlock, because both start with the lower ID.
  it.each(['lower to higher', 'higher to lower'] as const)(
    'locks the lower ID first when moving from %s',
    async (direction) => {
      const ops = await insertAccount(database.db, 'ops');
      const [lower = '', higher = ''] = [newId(), newId()].sort();
      // Saved in the opposite order, so reading the table in order would lock the higher ID first.
      await insertProject(database.db, ops.id, 'active', higher);
      await insertProject(database.db, ops.id, 'active', lower);
      const [from, to] = direction === 'lower to higher' ? [lower, higher] : [higher, lower];
      const { jobId } = await createJob(context(database.db), ops.id, jobInput(from));
      const [, move] = await lockRace(database, {
        first: (db) =>
          db.transaction(async (tx) => {
            await tx.select().from(projects).where(eq(projects.id, lower)).for('update');
          }),
        inspectWhileBlocked: async () => {
          await expectUnlocked(projects, higher);
          await expectUnlocked(jobs, jobId);
        },
        second: (db) =>
          outcome(updateJob(context(db), ops.id, { jobId, revision: 1, input: jobInput(to) })),
        waitsOn: projectShare,
      });
      expect(move).toMatchObject({ value: { revision: 2, changed: true } });
      const [moved] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
      expect(moved?.projectId).toBe(to);
    },
  );
});
