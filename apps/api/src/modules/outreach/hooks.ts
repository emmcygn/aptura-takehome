import { prospects } from '@aptura/db';
import { eq } from 'drizzle-orm';
import type { ModuleHooks } from '../../core/hooks.js';
import { seedProspects } from './demo.js';
import { scrubProspect } from './outreach.js';

/*
 * Erasure: an expert who came in through outreach also has a prospect cluster
 * (source records, golden fields). This scrubs it in the shared erasure
 * transaction and keeps an email hash on the suppression list. Prospects who
 * never signed up are erased by ops through `outreach.eraseProspect`.
 * Tables: prospects, prospect_source_records, outreach_enrollments,
 * contact_suppressions. The merge log and review pairs hold IDs only.
 */
export const hooks: ModuleHooks = {
  erasure: [
    {
      name: 'outreach.erase_prospect',
      async run(tx, { expertId }) {
        const [linked] = await tx
          .select({ id: prospects.id })
          .from(prospects)
          .where(eq(prospects.expertUserId, expertId));
        if (linked !== undefined) await scrubProspect(tx, linked.id);
      },
    },
  ],
  demo: [
    {
      name: 'outreach.demo_prospects',
      bind: () => ({ afterCoreSeed: ({ db }) => seedProspects(db) }),
    },
  ],
};
