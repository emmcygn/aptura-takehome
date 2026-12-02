import { defineHandlers } from '../../core/jobs/handler.js';
import { parseCv } from './cv/parse-job.js';
import { cvMode } from './cv/reader.js';

export const handlers = defineHandlers({
  /** While reading CVs is off, this does nothing, and the job counts as done. */
  'profile.parse': async (payload, ctx) => {
    const mode = cvMode(ctx.env);
    if (mode !== null) await parseCv(ctx, payload, mode);
  },
});
