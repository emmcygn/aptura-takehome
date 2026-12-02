import { prospects } from '@aptura/db';
import { eq } from 'drizzle-orm';
import type { ModuleHooks } from '../../core/hooks.js';
import { seedProspects } from './demo.js';
import { recoveryPassFence } from '../../core/recovery/fence.js';
import { scrubProspect } from './outreach.js';
import { queueTick, sequencesOn } from './sequences/engine.js';
import { seedSequences } from './sequences/seed.js';

/** With OUTREACH_SEQUENCES=on, the worker queues one sequence tick a minute. Off: unscheduled. */
export const SEQUENCE_SCHEDULE = {
  name: 'outreach.sequence_schedule',
  intervalMs: 60_000,
  batchSize: 1,
};

/*
 * Erasure: an expert who came in through outreach also has a prospect cluster
 * (source records, golden fields). This scrubs it in the shared erasure
 * transaction and keeps an email hash on the suppression list. Prospects who
 * never signed up are erased by ops through `outreach.eraseProspect`.
 * Tables: prospects, prospect_source_records, outreach_enrollments,
 * contact_suppressions. The merge log and review pairs hold IDs only.
 */
export const hooks: ModuleHooks = {
  recovery: [
    {
      ...SEQUENCE_SCHEDULE,
      enabled: sequencesOn,
      bind:
        () =>
        async ({ signal }) => {
          // One tick per minute at most, however many workers run this.
          const minute = Math.floor(Date.now() / 60_000);
          await recoveryPassFence(signal).write((tx) =>
            queueTick(tx, `outreach.sequence_tick:${minute}`),
          );
        },
    },
  ],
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
    {
      name: 'outreach.demo_sequences',
      // Seeded only with OUTREACH_SEQUENCES=on: off, nothing writes the sequence tables.
      bind: ({ env }) =>
        env !== undefined && sequencesOn(env)
          ? { afterCoreSeed: ({ db }) => seedSequences(db) }
          : {},
    },
  ],
};
