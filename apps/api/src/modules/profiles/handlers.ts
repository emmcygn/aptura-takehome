import { defineHandlers } from '../../core/jobs/handler.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { events } from './events.js';
import { lockParseOwner, writeParsedProfile } from './write-parsed-profile.js';

/** One handler for every job in `jobs.ts`. Runs in the worker: no HTTP or tRPC imports. */
export const handlers = defineHandlers({
  /** STUB(strand-2): saves the same parsed profile for every CV. */
  'profile.parse': async ({ expertId, fileId }, ctx) => {
    await ctx.applyOnce(
      'profile.write',
      async (tx) => {
        if (!(await writeParsedProfile(tx, { expertId, fileId, parsedCv: { stub: true } }))) return;
        await recordModuleEvent(tx, events, {
          actor: null,
          type: 'profile.parsed',
          subjectType: 'expert_profile',
          subjectId: expertId,
          expertId,
          payload: { fileId },
        });
      },
      (tx) => lockParseOwner(tx, expertId),
    );
  },
});
