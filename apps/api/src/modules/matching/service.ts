import { expertProfiles, projects, users } from '@aptura/db';
import type { MatchingService } from '@aptura/ports';
import { and, asc, eq } from 'drizzle-orm';
import { AppError } from '../../core/errors/app-error.js';
import type { SeamDeps } from '../../seams.js';

const DEFAULT_LIMIT = 20;

/** STUB(strand-2): lists the experts in the pool, oldest account first, all with one score. */
export function createMatchingService({ db }: SeamDeps): MatchingService {
  return {
    async rank({ projectId, limit = DEFAULT_LIMIT }) {
      const [project] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, projectId));
      if (project === undefined) {
        throw new AppError({
          code: 'NOT_FOUND',
          reason: 'project_not_found',
          message: 'This project does not exist.',
        });
      }
      const experts = await db
        .select({ expertId: expertProfiles.userId })
        .from(expertProfiles)
        .innerJoin(users, eq(users.id, expertProfiles.userId))
        .where(and(eq(users.status, 'active'), eq(expertProfiles.poolStatus, 'active')))
        .orderBy(asc(users.createdAt), asc(users.id))
        .limit(limit);
      return experts.map(({ expertId }) => ({
        expertId,
        score: 50,
        reasons: [{ label: 'stub', detail: 'Ordered by sign-up date.', weight: 1 }],
      }));
    },
  };
}
