import {
  lockExpertsForPersonalData,
  projectMatchRules,
  projects,
  users,
  type Tx,
} from '@aptura/db';
import { and, eq, isNull } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { retryableTransaction } from '../../core/transaction.js';
import type { MatchRulesView } from '../../talent/match/views.js';
import { requirementsSchema, type Requirement } from '../../talent/requirements.js';
import { canonicalTag } from '../../talent/taxonomy/index.js';
import { events } from './events.js';
import {
  isAllowedRule,
  loadRules,
  projectNotFound,
  readSavedRules,
  type SavedRules,
} from './facts.js';
import { inSnapshot } from './ranking.js';

type Deps = Pick<Context, 'db'>;

/**
 * Uses each term's standard name, so `financial modeling` and `financial
 * modelling` are one rule. Refuses a term that isn't on the reviewed list, so
 * a rule can't be about who someone is. The error never repeats the term,
 * because it could be a personal detail.
 */
export function cleanRequirements(items: readonly Requirement[]): Requirement[] {
  if (items.some((item) => 'tag' in item && !isAllowedRule(item.tag, item.kind))) {
    throw new AppError({
      code: 'BAD_REQUEST',
      reason: 'unknown_term',
      message:
        'A rule uses a term that isn’t on our list yet. Use a term from the list, or ask the Aptura team to add it.',
    });
  }
  const cleaned = items.map((item) =>
    'tag' in item ? { ...item, tag: canonicalTag(item.tag, item.kind) } : item,
  );
  const parsed = requirementsSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new AppError({
      code: 'BAD_REQUEST',
      reason: 'invalid_input',
      message: 'Two rules mean the same thing. Remove one, then try again.',
    });
  }
  return parsed.data;
}

export function rulesView(projectId: string, rules: SavedRules): MatchRulesView {
  return { projectId, ...rules };
}

export function readRules({ db }: Deps, id: string): Promise<MatchRulesView> {
  const projectId = id.toLowerCase();
  return inSnapshot(db, async (tx) => {
    const { rules } = await loadRules(tx, projectId);
    return rulesView(projectId, rules);
  });
}

/** Call after taking the actor's row lock: a deactivated ops user can no longer change anything. */
export async function assertActiveOps(tx: Tx, actorId: string): Promise<void> {
  const [actor] = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, actorId),
        eq(users.role, 'ops'),
        eq(users.status, 'active'),
        isNull(users.anonymizedAt),
      ),
    );
  if (actor === undefined) {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'wrong_role',
      message: 'You do not have access to this.',
    });
  }
}

export function saveRules(
  { db }: Deps,
  actorId: string,
  input: { projectId: string; expectedRevision: number; items: Requirement[] },
): Promise<{ revision: number }> {
  const items = cleanRequirements(input.items);
  const projectId = input.projectId.toLowerCase();
  const { expectedRevision } = input;
  return retryableTransaction(db, async (tx) => {
    // Lock order: the person, the project, then its rules.
    await lockExpertsForPersonalData(tx, [], [], [actorId]);
    await assertActiveOps(tx, actorId);
    // Two first saves at once have no rules row to lock, so they wait here.
    const [project] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('no key update');
    if (project === undefined) throw projectNotFound();
    const [saved] = await tx
      .select({ revision: projectMatchRules.revision, items: projectMatchRules.items })
      .from(projectMatchRules)
      .where(eq(projectMatchRules.projectId, projectId))
      .for('update');
    // Saving over a rule we can't use would drop it without anyone seeing it, so this throws.
    if (saved !== undefined) readSavedRules(saved.items);
    if ((saved?.revision ?? 0) !== expectedRevision) {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'stale_revision',
        message: 'The saved rules have changed since you started editing.',
      });
    }
    const revision = expectedRevision + 1;
    await tx
      .insert(projectMatchRules)
      .values({ projectId, items, revision, updatedBy: actorId })
      .onConflictDoUpdate({
        target: projectMatchRules.projectId,
        set: { items, revision, updatedBy: actorId },
      });
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'match_rules.updated',
      subjectType: 'project',
      subjectId: projectId,
      payload: { revision, ruleCount: items.length },
    });
    return { revision };
  });
}
