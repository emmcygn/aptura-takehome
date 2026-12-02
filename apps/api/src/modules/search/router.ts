import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit } from '../../core/rate-limit.js';
import { opsProcedure, router } from '../../trpc.js';
import { searchRequestSchema } from './query.js';
import { readOptions, runSearch } from './service.js';

/** A search can check up to 5,000 people, so each ops user has a limit. */
const SEARCH_LIMIT = { name: 'search.run', limit: 120, windowSeconds: 15 * 60 };

/** Strand 2: pool search. Ops only. It finds people, but never assigns them. */
export const searchRouter = router({
  options: opsProcedure.query(({ ctx }) => readOptions(ctx)),

  /** It only reads, but it's a POST, so filters never go in a URL or a log of URLs. */
  run: opsProcedure.input(searchRequestSchema).mutation(async ({ ctx, input }) => {
    await consumeRateLimit(ctx, SEARCH_LIMIT, [ctx.user.id.toLowerCase()]);
    checkRequestDeadline(ctx.deadline);
    return runSearch(ctx, ctx.user.id, input);
  }),
});
