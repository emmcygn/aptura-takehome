import { createHash } from 'node:crypto';
import {
  assessmentAttemptDelivery,
  assessmentAttempts,
  assessmentClock,
  type Tx,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { AppError } from '../../core/errors/app-error.js';
import { retryableTransaction } from '../../core/transaction.js';
import * as api from './api-types.js';
import { applyAnswerChanges, areValidChanges, type SavedAnswers } from './content/quiz.js';
import { canWork, closeIfDue, handIn, lockAttempt } from './lifecycle.js';
import {
  limitWrites,
  notFound,
  readQuizAttempt,
  requestIdReused,
  versionNotAvailable,
  type QuizDeps,
  type QuizRow,
} from './rows.js';
import { toAttemptView, toProgress } from './views.js';

async function lockOwned(tx: Tx, expertId: string, attemptId: string): Promise<QuizRow> {
  const row = await lockAttempt(tx, { attemptId, expertId });
  if (row === null || !row.ownerActive) throw notFound();
  return row;
}

async function reread(tx: Tx, { attempt }: QuizRow): Promise<QuizRow> {
  const row = await readQuizAttempt(tx, attempt.id, attempt.expertId);
  if (row === null) throw notFound();
  return row;
}

/**
 * Checks access to a locked attempt, then closes it if its time is up. An
 * expert who has lost access changes nothing here: the worker closes it.
 */
async function settle(tx: Tx, deps: QuizDeps, row: QuizRow, asOf: Date) {
  if (row.attempt.status !== 'in_progress') return { row, accessEnded: false };
  const access = deps.seams.assessmentAccess;
  if (!(await canWork(tx, access, row, asOf))) return { row, accessEnded: true };
  const closed = await closeIfDue(tx, access, row, asOf);
  return { row: closed ? await reread(tx, row) : row, accessEnded: false };
}

/** Reads an attempt the expert owns, closing it first if its time is up. */
export async function openOwned(tx: Tx, deps: QuizDeps, expertId: string, attemptId: string) {
  const locked = await lockOwned(tx, expertId, attemptId);
  const asOf = await assessmentClock(tx);
  return { ...(await settle(tx, deps, locked, asOf)), asOf };
}

export function getAttempt(
  deps: QuizDeps,
  expertId: string,
  attemptId: string,
): Promise<api.AttemptView> {
  return retryableTransaction(deps.db, async (tx) => {
    const { row, asOf, accessEnded } = await openOwned(tx, deps, expertId, attemptId);
    return toAttemptView(row, asOf, accessEnded);
  });
}

type SaveInput = {
  attemptId: string;
  saveId: string;
  baseRevision: number;
  changes: api.AnswerChanges;
};

/** The same input always has the same hash, whatever order its questions are in. */
function hashSave({ baseRevision, changes }: SaveInput): string {
  const ordered = Object.entries(changes).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash('sha256')
    .update(JSON.stringify([baseRevision, ordered]))
    .digest('hex');
}

export function saveAnswers(
  deps: QuizDeps,
  expertId: string,
  input: SaveInput,
): Promise<api.SaveResult> {
  return retryableTransaction(deps.db, async (tx) => {
    const { attemptId, saveId, baseRevision, changes } = input;
    const locked = await lockOwned(tx, expertId, attemptId);
    const asOf = await assessmentClock(tx);
    const reply = (outcome: api.SaveResult['outcome'], row: QuizRow, accessEnded = false) =>
      api.saveResult.parse({ outcome, attempt: toProgress(row, asOf, accessEnded) });

    // Only an exact repeat of the last save is answered here. A lost reply can be
    // read again, even after the attempt ends. It changes nothing.
    const hash = hashSave(input);
    const usesLastId = locked.saved?.lastSaveId === saveId;
    if (usesLastId && locked.delivery?.lastSaveHash === hash) {
      const open = locked.attempt.status === 'in_progress';
      const access = deps.seams.assessmentAccess;
      return reply('saved', locked, open && !(await canWork(tx, access, locked, asOf)));
    }

    const { row, accessEnded } = await settle(tx, deps, locked, asOf);
    if (accessEnded) return reply('access_ended', row, true);
    if (row.attempt.status !== 'in_progress') return reply('closed', row);
    // Check this only while it is open, so an ended attempt always shows its ending.
    if (usesLastId) throw requestIdReused();
    const { content, saved } = row;
    if (content === null || saved === null) throw versionNotAvailable();
    if (baseRevision !== saved.revision) return reply('stale', row);
    if (!areValidChanges(content, changes)) {
      throw new AppError({
        code: 'BAD_REQUEST',
        reason: 'invalid_answer',
        message: 'One of these answers does not fit its question.',
      });
    }
    await limitWrites(tx, deps.env, 'answer', expertId, attemptId);

    const responses: SavedAnswers = {
      schemaVersion: 1,
      revision: saved.revision + 1,
      lastSaveId: saveId,
      savedAt: asOf.toISOString(),
      answers: applyAnswerChanges(saved.answers, changes),
    };
    await tx
      .update(assessmentAttempts)
      .set({ responses })
      .where(eq(assessmentAttempts.id, attemptId));
    await tx
      .insert(assessmentAttemptDelivery)
      .values({
        attemptId,
        expertId,
        originalTimeLimitSeconds: row.rules.timeLimitSeconds,
        lastSaveHash: hash,
      })
      .onConflictDoUpdate({
        target: assessmentAttemptDelivery.attemptId,
        set: { lastSaveHash: hash },
      });
    return reply('saved', { ...row, saved: responses });
  });
}

export function submitAttempt(
  deps: QuizDeps,
  expertId: string,
  { attemptId, revision }: { attemptId: string; revision: number },
): Promise<api.SubmitResult> {
  return retryableTransaction(deps.db, async (tx) => {
    const { row, asOf, accessEnded } = await openOwned(tx, deps, expertId, attemptId);
    const reply = (outcome: api.SubmitResult['outcome'], current: QuizRow) =>
      api.submitResult.parse({ outcome, attempt: toProgress(current, asOf, accessEnded) });
    if (accessEnded) return reply('access_ended', row);
    const { attempt, saved } = row;
    if (attempt.status !== 'in_progress') {
      const replayed =
        attempt.status !== 'voided' &&
        attempt.endReason === 'handed_in' &&
        revision === saved?.revision;
      return reply(replayed ? 'submitted' : 'closed', row);
    }
    if (row.content === null || saved === null) throw versionNotAvailable();
    if (revision !== saved.revision) return reply('stale', row);
    await limitWrites(tx, deps.env, 'answer', expertId, attemptId);
    await handIn(tx, row, { endReason: 'handed_in', submittedAt: asOf }, asOf);
    return reply('submitted', await reread(tx, row));
  });
}
