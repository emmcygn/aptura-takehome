import type { MatchingService } from '@aptura/ports';
import type { Context } from '../../context.js';
import type { SeamDeps } from '../../seams.js';
import { MATCH_VERSION } from '../../talent/match/score.js';
import type { MatchGroupName, MatchPage } from '../../talent/match/views.js';
import { assertFresh, decodeCursor, encodeCursor, resultsChanged } from './cursor.js';
import { inSnapshot, loadRows, loadScope, rankGroup } from './ranking.js';
import { rulesView } from './rules.js';

export { readRules, saveRules } from './rules.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 50;

export interface ListMatchesInput {
  projectId: string;
  group: MatchGroupName;
  includePipeline: boolean;
  /** Also rank experts who said "not available right now". */
  includeUnavailable?: boolean | undefined;
  limit: number;
  cursor?: string | undefined;
}

/**
 * One page of a group. Every page works everything out again from a new
 * snapshot. It continues only if nothing that was used or shown has changed
 * since page 1, so nobody is skipped, repeated or shown with mixed facts.
 */
export function listMatches(
  { db, env }: Pick<Context, 'db' | 'env'>,
  { cursor: value, projectId, ...rest }: ListMatchesInput,
): Promise<MatchPage> {
  const input = { ...rest, projectId: projectId.toLowerCase() };
  const cursor = value === undefined ? null : decodeCursor(env, value, input);
  return inSnapshot(db, async (tx, now) => {
    if (cursor !== null) assertFresh(cursor, now);
    // Results are read as of now, not the time in the cursor. A result that has
    // expired or been decided since page 1 therefore changes the digest.
    const scope = await loadScope(tx, { ...input, asOf: now });
    const ranking = await rankGroup(tx, scope, input.group);
    if (cursor !== null && cursor.digest !== ranking.digest) throw resultsChanged();

    const offset = cursor?.offset ?? 0;
    const end = offset + input.limit;
    const asOf = cursor?.asOf ?? now;
    return {
      project: { id: input.projectId, name: scope.name },
      rules: rulesView(input.projectId, scope.rules),
      asOf,
      matchVersion: MATCH_VERSION,
      counts: ranking.counts,
      rows: await loadRows(tx, scope, ranking.order.slice(offset, end), offset),
      nextCursor:
        end < ranking.order.length
          ? encodeCursor(env, { ...input, offset: end, asOf, digest: ranking.digest })
          : null,
    };
  });
}

/** For other strands. By default only people who finished onboarding are ranked. */
export function createMatchingService({ db }: SeamDeps): MatchingService {
  return {
    rank({ projectId: id, limit = DEFAULT_LIMIT, includePipeline = false }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        return Promise.reject(new RangeError('Invalid ranking limit'));
      }
      const projectId = id.toLowerCase();
      return inSnapshot(db, async (tx, asOf) => {
        const scope = await loadScope(tx, { projectId, includePipeline, asOf });
        const { order } = await rankGroup(tx, scope, 'ranked');
        const rows = await loadRows(tx, scope, order.slice(0, limit), 0);
        return rows.map(({ expertId, score, reasons }) => ({ expertId, score, reasons }));
      });
    },
  };
}
