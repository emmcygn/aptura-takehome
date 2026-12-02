import { projectMatchRules } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { defineEvents, withEventChecks } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

/** Ops only: it doesn't belong on the history an expert can see. */
export const events = withEventChecks(
  defineEvents({
    'match_rules.updated': {
      subjectType: 'project',
      payload: { revision: f.number(), ruleCount: f.number() },
    },
  }),
  {
    'match_rules.updated': async (tx, event, payload) => {
      if (event.actor?.role !== 'ops' || event.expertId !== undefined) return false;
      const [rules] = await tx
        .select({ items: projectMatchRules.items })
        .from(projectMatchRules)
        .where(
          and(
            eq(projectMatchRules.projectId, event.subjectId),
            eq(projectMatchRules.revision, payload.revision),
            eq(projectMatchRules.updatedBy, event.actor.id),
          ),
        );
      return (
        rules !== undefined &&
        Array.isArray(rules.items) &&
        rules.items.length === payload.ruleCount
      );
    },
  },
);
