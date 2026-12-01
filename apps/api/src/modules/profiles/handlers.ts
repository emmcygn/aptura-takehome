import { defineHandlers } from '../../core/jobs/handler.js';
import { recordEvent } from '../../core/events/record-event.js';
import { writeParsedProfile } from './write-parsed-profile.js';

/** One handler for every job in `jobs.ts`. Runs in the worker: no HTTP or tRPC imports. */
export const handlers = defineHandlers({
  /** STUB(strand-2): saves the same parsed profile for every CV. */
  'profile.parse': async ({ expertId, fileId }, ctx) => {
    const parsed = {
      headline: 'Senior data engineer',
      summary: 'Ten years of building data platforms.',
      yearsExperience: 10,
      skills: ['python', 'sql'],
      domains: ['data engineering'],
      parsedCv: { stub: true },
    };
    await ctx.applyOnce('profile.write', async (tx) => {
      if (!(await writeParsedProfile(tx, { expertId, fileId, parsed }))) return;
      await recordEvent(tx, {
        actor: null,
        type: 'profile.parsed',
        subjectType: 'expert_profile',
        subjectId: expertId,
        expertId,
        payload: { fileId },
      });
    });
  },
});
