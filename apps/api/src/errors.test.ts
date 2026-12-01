import {
  applications,
  assessmentAttempts,
  assessments,
  assessmentVersions,
  events,
  files,
  jobs,
  newId,
  type Db,
} from '@aptura/db';
import { UploadRejectedError } from '@aptura/ports';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Context } from './context.js';
import { AppError } from './core/errors/app-error.js';
import { coreConstraintErrors } from './core/errors/constraint-errors.js';
import { recordEvent } from './core/events/record-event.js';
import { retryableTransaction } from './core/transaction.js';
import { toAppError } from './errors.js';
import { createCallerFactory, publicProcedure, router } from './trpc.js';
import { createTestApp, insertAccount, TestBrowser } from './testing/app.js';
import { insertUser, useTestDatabase } from './testing/database.js';

// The applications slot is empty until Strand 1 supplies the submit route.
vi.mock('./modules/applications/router.js', async () => {
  const [{ expertProcedure, router }, { applications }, { z }] = await Promise.all([
    import('./trpc.js'),
    import('@aptura/db'),
    import('zod'),
  ]);
  return {
    applicationsRouter: router({
      submit: expertProcedure
        .input(z.strictObject({ jobId: z.uuid() }))
        .mutation(({ ctx, input }) =>
          ctx.db
            .insert(applications)
            .values({ expertId: ctx.user.id, jobId: input.jobId })
            .returning({ id: applications.id }),
        ),
    }),
  };
});

const database = useTestDatabase();
let db: Db;
let expert: { id: string };
let ops: { id: string };
let jobId: string;

beforeAll(async () => {
  db = database.db;
  expert = await insertUser(db, 'expert');
  ops = await insertUser(db, 'ops');
  jobId = newId();
  await db
    .insert(jobs)
    .values({ id: jobId, title: 'Engineer', description: 'Build.', createdBy: ops.id });
});

/** Runs `work` as a procedure, with the same error handling as every real one. */
function callProcedure<T>(work: (ctx: Context) => Promise<T>): Promise<T> {
  const testRouter = router({ run: publicProcedure.mutation(({ ctx }) => work(ctx)) });
  const { deps } = createTestApp(db);
  const ctx: Context = {
    ...deps,
    user: null,
    requestId: 'test-request',
    site: null,
    wrongSite: false,
    http: {
      ip: '127.0.0.1',
      userAgent: null,
      token: null,
      setToken: () => undefined,
    },
  };
  return createCallerFactory(testRouter)(ctx).run() as Promise<T>;
}

describe('database errors become API errors', () => {
  it('a double application submit: one row, and a typed CONFLICT for the other', async () => {
    const app = createTestApp(db);
    const account = await insertAccount(db, 'expert');
    const browser = new TestBrowser(app);
    expect((await browser.signIn('expert', account.email)).status).toBe(200);
    const submit = () => browser.mutate('expert', 'applications.submit', { jobId });

    const results = await Promise.all([submit(), submit()]);

    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(results.find(({ status }) => status === 409)?.error).toMatchObject({
      message: 'You have already applied to this job.',
      data: { code: 'CONFLICT', reason: 'already_applied', path: 'applications.submit' },
    });
    expect(await db.select().from(applications)).toHaveLength(1);
  });

  it('the attempt limit', async () => {
    const assessmentId = newId();
    const versionId = newId();
    await db
      .insert(assessments)
      .values({ id: assessmentId, kind: 'quiz', title: 'SQL', createdBy: ops.id });
    await db.insert(assessmentVersions).values({
      id: versionId,
      assessmentId,
      version: 1,
      content: {},
      passScore: 70,
      maxAttempts: 1,
      publishedAt: new Date(),
      createdBy: ops.id,
    });
    const attempt = (attemptNumber: number) =>
      callProcedure((ctx) =>
        ctx.db.insert(assessmentAttempts).values({
          expertId: expert.id,
          assessmentId,
          assessmentVersionId: versionId,
          attemptNumber,
          status: 'expired',
        }),
      );
    await attempt(1);

    await expect(attempt(2)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      cause: { reason: 'no_attempts_left' },
    });
  });

  it('a frozen row', async () => {
    const fileId = newId();
    const eventId = await db.transaction(async (tx) => {
      await tx.insert(files).values({
        id: fileId,
        ownerUserId: expert.id,
        kind: 'cv',
        storageKey: `cv/${expert.id}/${fileId}`,
        contentType: 'application/pdf',
        sizeBytes: 1,
        uploadedAt: new Date(),
      });
      return recordEvent(tx, {
        actor: { id: expert.id, role: 'expert' },
        expertId: expert.id,
        type: 'file.uploaded',
        subjectType: 'file',
        subjectId: fileId,
        payload: { kind: 'cv' },
      });
    });

    await expect(
      callProcedure((ctx) =>
        ctx.db.update(events).set({ type: 'file.changed' }).where(eq(events.id, eventId)),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', cause: { reason: 'record_locked' } });
    const [event] = await db.select().from(events).where(eq(events.id, eventId));
    expect(event).toMatchObject({
      type: 'file.uploaded',
      subjectId: fileId,
      actorUserId: expert.id,
    });
  });

  it('a missing related row, and a unique constraint without its own message', async () => {
    await expect(
      callProcedure((ctx) => ctx.db.insert(applications).values({ expertId: newId(), jobId })),
    ).rejects.toMatchObject({ code: 'CONFLICT', cause: { reason: 'related_record_conflict' } });
    await expect(
      callProcedure((ctx) =>
        ctx.db.insert(jobs).values({
          id: jobId,
          title: 'Again',
          description: 'Same id.',
          createdBy: ops.id,
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', cause: { reason: 'already_exists' } });
  });

  it('leaves an unexpected check violation as an internal error', async () => {
    await expect(
      callProcedure((ctx) =>
        ctx.db
          .insert(jobs)
          .values({ title: 'x', description: 'x', createdBy: ops.id, rateMinMinor: 5 }),
      ),
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });

  it('only names constraints that exist, so a rename cannot go unnoticed', async () => {
    const rows = await db.execute<{ name: string }>(sql`
      SELECT conname::text AS name FROM pg_constraint
      UNION SELECT indexrelid::regclass::text FROM pg_index
    `);
    const existing = new Set(rows.map((row) => row.name));
    // Raised by triggers with this constraint name; there is no such object.
    const raisedByTriggers = [
      'assessment_attempts_max_attempts',
      'assessment_attempts_published_version',
      'contracts_published_template_version',
    ];
    for (const name of raisedByTriggers) {
      const [found] = await db.execute<{ total: number }>(
        sql`SELECT count(*)::int AS total FROM pg_proc WHERE prosrc LIKE ${`%${name}%`}`,
      );
      expect(found?.total, name).toBeGreaterThan(0);
      existing.add(name);
    }

    expect(Object.keys(coreConstraintErrors).filter((name) => !existing.has(name))).toEqual([]);
  });

  it('refused uploads, without the storage key', () => {
    const error = toAppError(new UploadRejectedError('size', 'size 1 for cv/secret-key'));

    expect(error).toMatchObject({ code: 'BAD_REQUEST', reason: 'upload_too_large' });
    expect(error?.message).not.toContain('secret-key');
  });

  it('keeps an AppError thrown by a service', async () => {
    await expect(
      callProcedure(() =>
        Promise.reject(new AppError({ code: 'NOT_FOUND', reason: 'gone', message: 'Gone.' })),
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', cause: { reason: 'gone' } });
  });

  it('does not blame the caller for a zod error inside a service', async () => {
    await expect(callProcedure(() => Promise.resolve(z.string().parse(1)))).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });
});

describe('retryableTransaction', () => {
  const failWith = (code: string) =>
    Object.assign(new Error('wrapped'), {
      cause: Object.assign(new Error('database'), { name: 'PostgresError', code }),
    });

  it.each(['40P01', '40001'])('tries %s again, three times at most', async (code) => {
    let calls = 0;
    const error = failWith(code);

    await expect(
      retryableTransaction(db, () => {
        calls += 1;
        return Promise.reject(error);
      }),
    ).rejects.toBe(error);

    expect(calls).toBe(3);
    expect(toAppError(error)).toMatchObject({ code: 'CONFLICT', reason: 'try_again' });
  });

  it('does not try anything else again', async () => {
    let calls = 0;

    await expect(
      retryableTransaction(db, () => {
        calls += 1;
        return Promise.reject(failWith('23505'));
      }),
    ).rejects.toThrow('wrapped');

    expect(calls).toBe(1);
  });

  it('gets both transactions through a real deadlock', async () => {
    const [a, b] = [await insertUser(db, 'expert'), await insertUser(db, 'expert')];
    const lock = (id: string) => sql`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
    let tries = 0;
    let waiting = 0;
    let release = (): void => undefined;
    const bothHoldOne = new Promise<void>((resolve) => (release = resolve));

    const lockBoth = (first: string, second: string) => {
      let firstTry = true;
      return retryableTransaction(db, async (tx) => {
        tries += 1;
        await tx.execute(lock(first));
        if (firstTry) {
          firstTry = false;
          waiting += 1;
          if (waiting === 2) release();
          await bothHoldOne;
        }
        await tx.execute(lock(second));
      });
    };
    await Promise.all([lockBoth(a.id, b.id), lockBoth(b.id, a.id)]);

    expect(tries).toBeGreaterThanOrEqual(3);
  });

  it('runs at READ COMMITTED, which the attempt limit needs', async () => {
    const level = await retryableTransaction(db, async (tx) => {
      const [row] = await tx.execute<{ transaction_isolation: string }>(
        sql`SHOW transaction_isolation`,
      );
      return row?.transaction_isolation;
    });

    expect(level).toBe('read committed');
  });
});
